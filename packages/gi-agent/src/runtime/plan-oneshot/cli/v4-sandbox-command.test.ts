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
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

/**
 * V4 沙盒声明盘面的**协议层**测试（`--evolution-v4`；全部离线，引擎一律注入假函数）。
 *
 * 钉的是三件事，全部是"V4 有没有真的接上生产路径"的判据：
 * 1. **旧臂零变化**：`v4Scenarios` 未开时 `scenario` 仍按未知键拒收（错误文案逐字沿用旧
 *    列表）、提示词段不多一个字符、投影不多任何字段 ⇒ V3 四臂与 Mental 臂的字节不动。
 * 2. **V4 臂受理与拒绝**：`scenario` 合法则进命令、非法则当场拒且**不调引擎**（不花 COR、
 *    不加轮）；对手私有面（`opponentHand` 一类）在场景里仍被点名拒。
 * 3. **投影**：只有 V4 且引擎回了声明读数时才把这几个数透给模型（`round` 是关键一格——
 *    模型必须能核对自己验的是哪一回合）。
 */

import { describe, expect, it } from "vitest"

import {
  V3_SANDBOX_MAX_SCENARIO_CHARACTERS,
  V3_SANDBOX_MAX_SCENARIO_ROUND,
  createV3SandboxCorrection,
  parseV3SandboxCommand,
  projectV3SandboxResult,
  v3SandboxSystemSection,
  v4SandboxScenarioSection,
  type V3RuleSandboxEngine,
  type V3RuleSandboxResult,
} from "./v3-sandbox-correction.js"

const STEP = { action_case: "useSkill", skill_type: "elemental_skill" } as const

function commandOf(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    action: "sandbox",
    tool: "simulate_line",
    line: [STEP],
    ownHand: [332001],
    ownDice: [3, 3, 8],
    ...over,
  }
}

/** 一条合法的中盘 / 斩杀声明盘面 */
const SCENARIO = {
  round: 2,
  own: { hp: [10, 8, 8], energy: [2, 0, 1] },
  opponentPublic: { hp: [3, 4, 4], energy: [0, 2, 0], activeIndex: 0 },
}

/** 假引擎（记录调用次数与收到的请求，用于断言"拒绝时不执行"） */
function recordingEngine(result: Record<string, unknown> = {}): { engine: V3RuleSandboxEngine, calls: () => number, lastRequest: () => unknown } {
  let calls = 0
  let last: unknown = null
  const engine: V3RuleSandboxEngine = ((input: { request?: unknown }) => {
    calls += 1
    last = input.request
    return {
      tool: "simulate_line",
      ok: true,
      steps: [],
      requestedSteps: 1,
      playedRounds: 1,
      ended: "steps-exhausted",
      draftUsed: false,
      thenMiss: [],
      checkpointFails: [],
      hand: [],
      dice: [],
      characters: [],
      guards: [],
      ...result,
    } as unknown as V3RuleSandboxResult
  }) as V3RuleSandboxEngine
  return { engine, calls: () => calls, lastRequest: () => last }
}

describe("旧臂（未开 V4）：scenario 仍是未知键，提示词与投影零变化", () => {
  it("默认参数下 scenario 被拒，且错误里的允许键列表与旧臂逐字一致（没有 scenario）", () => {
    const parsed = parseV3SandboxCommand(commandOf({ scenario: SCENARIO }))
    expect(parsed.ok).toBe(false)
    if (parsed.ok) return
    const text = parsed.issues.join("\n")
    expect(text).toMatch(/unexpected sandbox command keys: scenario/)
    expect(text).toContain("allowed: tool, opening, line, ownHand, ownDice, rounds")
    expect(text).not.toContain("scenario, ")
  })

  it("提示词段：基础段不出现 V4 声明盘面章节；V4 段函数返回空串", () => {
    const base = v3SandboxSystemSection()
    expect(base).not.toContain("## Declared position")
    expect(base).not.toContain("opponentPublic")
    expect(v4SandboxScenarioSection(false)).toBe("")
  })

  it("投影：未开 v4Scenarios 时即使引擎回了 scenario 也不透出", () => {
    const projected = projectV3SandboxResult({
      tool: "simulate_line",
      ok: true,
      steps: [],
      scenario: { round: 2, ownHp: [10], ownEnergy: [2], opponentHp: [3], opponentEnergy: [0], opponentActiveDefId: 2201 },
    }, { requestedSteps: 1 })
    expect(projected.scenario).toBeUndefined()
    expect("scenario" in projected).toBe(false)
  })
})

describe("V4 臂：scenario 受理、非法拒收（不调引擎）、提示词追加", () => {
  it("合法 scenario 进命令（三个键原样保留）", () => {
    const parsed = parseV3SandboxCommand(commandOf({ scenario: SCENARIO }), { v4Scenarios: true })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.command.scenario).toEqual(SCENARIO)
  })

  it("省略 scenario 时命令里没有该键（不影响旧形态的用法）", () => {
    const parsed = parseV3SandboxCommand(commandOf(), { v4Scenarios: true })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect("scenario" in parsed.command).toBe(false)
  })

  it("非法形态逐条拒：越界回合 / 未知板面键 / 负数 HP / 出战 0 HP / 越界下标", () => {
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ round: V3_SANDBOX_MAX_SCENARIO_ROUND + 1 }, /scenario\.round must be an integer in 1\.\./],
      [{ round: 2, extra: 1 }, /scenario has unknown keys: extra/],
      [{ round: 2, own: { hp: [-1] } }, /scenario\.own\.hp\[0\] must be a non-negative integer/],
      [{ round: 2, opponentPublic: { hp: [0, 4], activeIndex: 0 } }, /0 HP/],
      [{ round: 2, opponentPublic: { hp: [1, 4], activeIndex: 5 } }, /out of range for hp/],
      [{ round: 2, opponentPublic: { energy: [0], hand: [1] } }, /unknown keys: hand/],
    ]
    for (const [scenario, pattern] of cases) {
      const parsed = parseV3SandboxCommand(commandOf({ scenario }), { v4Scenarios: true })
      expect(parsed.ok, JSON.stringify(scenario)).toBe(false)
      if (parsed.ok) continue
      expect(parsed.issues.join("\n"), JSON.stringify(scenario)).toMatch(pattern)
    }
  })

  it("对手私有面在场景里仍被点名拒（scenario 不是绕过零全知的接口）", () => {
    const parsed = parseV3SandboxCommand(commandOf({ scenario: { round: 2, opponentHand: [1] } }), { v4Scenarios: true })
    expect(parsed.ok).toBe(false)
    if (parsed.ok) return
    expect(parsed.issues.join("\n")).toMatch(/scenario has unknown keys: opponentHand/)
  })

  it("角色数上限：超过 4 名角色拒收", () => {
    const tooMany = Array.from({ length: V3_SANDBOX_MAX_SCENARIO_CHARACTERS + 1 }, () => 1)
    const parsed = parseV3SandboxCommand(commandOf({ scenario: { round: 2, opponentPublic: { hp: tooMany } } }), { v4Scenarios: true })
    expect(parsed.ok).toBe(false)
    if (parsed.ok) return
    expect(parsed.issues.join("\n")).toMatch(/at most 4 characters/)
  })

  it("提示词：V4 段追加在基础段之后，且只追加（基础段原文逐字保留）", () => {
    const v4 = v4SandboxScenarioSection(true)
    expect(v4).toContain("## Declared position (this V4 arm only)")
    expect(v4).toContain("scenario.round")
    expect(v4).toContain("opponentPublic")
    expect(v3SandboxSystemSection() + v4).toContain("# Rule sandbox (dry run tool)")
  })
})

describe("V4 臂端到端（假引擎）：受理才执行、拒绝不花调用", () => {
  const DRAFT = { version: "GamePlanV2", planId: "p", opening: { chooseActive: [], mulligan: [], reroll: [] }, rules: [], phases: [], intents: [] }

  it("合法 scenario ⇒ 引擎收到带 scenario 的请求", async () => {
    const recorder = recordingEngine()
    const handler = createV3SandboxCorrection({
      deckCode: "DECK",
      gameVersion: "v6.6.0",
      draft: () => DRAFT,
      engine: recorder.engine,
      v4Scenarios: true,
    })
    const outcome = await handler.apply(commandOf({ scenario: SCENARIO }), { turn: 1 })
    expect(outcome.ok).toBe(true)
    expect(recorder.calls()).toBe(1)
    expect((recorder.lastRequest() as { scenario?: unknown }).scenario).toEqual(SCENARIO)
  })

  it("V4 未开 ⇒ scenario 被拒且**不调引擎**（不花 COR、不加轮）", async () => {
    const recorder = recordingEngine()
    const handler = createV3SandboxCorrection({
      deckCode: "DECK",
      gameVersion: "v6.6.0",
      draft: () => DRAFT,
      engine: recorder.engine,
    })
    const outcome = await handler.apply(commandOf({ scenario: SCENARIO }), { turn: 1 })
    expect(outcome.ok).toBe(false)
    expect(recorder.calls()).toBe(0)
  })

  it("V4 开但 scenario 非法 ⇒ 同样不调引擎", async () => {
    const recorder = recordingEngine()
    const handler = createV3SandboxCorrection({
      deckCode: "DECK",
      gameVersion: "v6.6.0",
      draft: () => DRAFT,
      engine: recorder.engine,
      v4Scenarios: true,
    })
    const outcome = await handler.apply(commandOf({ scenario: { round: 0 } }), { turn: 1 })
    expect(outcome.ok).toBe(false)
    expect(recorder.calls()).toBe(0)
  })
})

describe("V4 投影：只有开了 v4Scenarios 才透出声明读数", () => {
  const ENGINE_RESULT = {
    tool: "simulate_line",
    ok: true,
    steps: [],
    scenario: { applied: true, round: 2, ownHp: [10, 8, 8], ownEnergy: [2, 0, 1], opponentHp: [3, 4, 4], opponentEnergy: [0, 2, 0], opponentActiveDefId: 2201 },
  }

  it("开 ⇒ round / 双方 HP 与充能 / 对手出战 defId 全部透出", () => {
    const projected = projectV3SandboxResult(ENGINE_RESULT, { requestedSteps: 1, v4Scenarios: true })
    expect(projected.scenario).toEqual({
      round: 2,
      ownHp: [10, 8, 8],
      ownEnergy: [2, 0, 1],
      opponentHp: [3, 4, 4],
      opponentEnergy: [0, 2, 0],
      opponentActiveDefId: 2201,
    })
  })

  it("形状不完整 ⇒ 整段丢弃（不回半份读数）", () => {
    for (const broken of [
      { ...ENGINE_RESULT.scenario, ownHp: undefined },
      { ...ENGINE_RESULT.scenario, round: "2" },
      { ...ENGINE_RESULT.scenario, opponentHp: [1, -1] },
    ]) {
      const projected = projectV3SandboxResult({ ...ENGINE_RESULT, scenario: broken }, { requestedSteps: 1, v4Scenarios: true })
      expect(projected.scenario, JSON.stringify(broken)).toBeUndefined()
    }
  })

  it("引擎没回 scenario（未声明盘面）⇒ 不透出", () => {
    const projected = projectV3SandboxResult({ tool: "simulate_line", ok: true, steps: [] }, { requestedSteps: 1, v4Scenarios: true })
    expect(projected.scenario).toBeUndefined()
  })
})
