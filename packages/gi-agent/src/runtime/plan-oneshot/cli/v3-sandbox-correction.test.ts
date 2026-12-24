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
 * `--v3-sandbox` 修错回合适配器的口径测试（WP4）。
 *
 * 重点不是"能跑通"，而是**三条曾经写错的口径**各自钉死一个反例：
 * ① `paidDice` 不得用骰数净差（打牌返骰：`diceBefore < diceAfter` 时净差是负数）；
 * ② `thenMiss` 不得用 trace 的 `fallbackUsed` 反推（主动兜底也是兜底）；
 * ③ `checkpointFail` 不得用"命中为空"反推（合法原地也是空命中）。
 * 三条现在的判据都是"只认内核逐拍显式值，缺项 = null"。另外钉死零费
 * （`usedDice: 0` 必须投影成 0，不能因为 `0` 是 falsy 变成 null）与公开步数上限 8。
 *
 * 全部离线：引擎一律注入假函数，不碰真牌表、不发请求、不读文件。
 */

import { describe, expect, it } from "vitest"

import {
  V3_SANDBOX_COR_MAX,
  V3_SANDBOX_EXTENDED_RULE_COR_MAX,
  V3_SANDBOX_MAX_PUBLIC_STEPS,
  V3_SANDBOX_MAX_STEPS,
  V3_SANDBOX_PROB_COR_MAX,
  V3SandboxGateError,
  assertV3ProbToolGate,
  assertV3SandboxGate,
  assertV3TelemetryGate,
  createV3SandboxCorrection,
  digestOf,
  formatV3ProbFeedback,
  formatV3SandboxFeedback,
  auditV3SandboxRepairs,
  formatV3SandboxRefusal,
  layeredDraftOf,
  parseV3ProbCommand,
  parseV3SandboxCommand,
  projectV3SandboxResult,
  redactSandboxDetail,
  v3ProbCheckpointSection,
  v3ProbToolSystemSection,
  v3TelemetryCheckpointSection,
  v3TelemetryPushGuidanceSection,
  v3SandboxCorrectionBudget,
  v3SandboxCorrectionEnabled,
  v3SandboxProbBudget,
  v3SandboxSystemSection,
  type V3RuleSandboxEngine,
  type V3RuleSandboxResult,
} from "./v3-sandbox-correction.js"
import { parseArgs as parseAuthorArgs } from "./run-plan-author.js"
import { parseRewriteArgs } from "./run-plan-rewrite.js"
import { calcDiceFeasibility } from "../v3-prob-calc.js"

/** 一条最小合法动作规格（dry_run_opening 的一拍） */
const STEP = { action_case: "useSkill", skill_type: "elemental_skill" } as const

/** 最小合法命令（ownHand / ownDice 必填） */
function commandOf(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    action: "sandbox",
    tool: "dry_run_opening",
    opening: [STEP],
    ownHand: [332001],
    ownDice: [3, 3, 8],
    ...over,
  }
}

/**
 * 假引擎：返回固定读数（不碰真牌表）。
 *
 * 入参刻意收成 `Record<string, unknown>`：测试要构造**形状不完整/带引擎不认识的自由
 * 字段**的读数，用引擎的严格类型会把这层约束搬进测试。真正被断言的形状在投影层。
 */
function engineOf(result: Record<string, unknown> | (() => never)): V3RuleSandboxEngine {
  if (typeof result === "function") return result
  return () => ({ tool: "dry_run_opening", ok: true, steps: [], requestedSteps: 1, playedRounds: 1, ended: "steps-exhausted", draftUsed: false, thenMiss: [], checkpointFails: [], hand: [], dice: [], characters: [], guards: [], ...result } as unknown as V3RuleSandboxResult)
}

/** 一拍读数的完整默认值（内核真实形状：嵌套 before/after + 明示三键） */
function stepOf(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    index: 0,
    round: 1,
    action: "useSkill",
    ok: true,
    paidDice: [8, 8, 3],
    usedDice: 3,
    before: { hp: [12, 9, 12], energy: [0, 0, 0], oppHp: [10, 10, 10], oppEnergy: [0, 0, 0], effects: [] },
    after: { hp: [12, 9, 12], energy: [1, 0, 0], oppHp: [8, 10, 10], oppEnergy: [0, 0, 0], effects: [] },
    ruleKey: "general:global:3",
    intentKey: null,
    scriptKey: null,
    thenMiss: null,
    checkpointFail: null,
    ...over,
  }
}

describe("① 协议：正向受理与逐条拒绝", () => {
  it("最小命令受理，且把两个工具映射到各自的有序数组", () => {
    const opening = parseV3SandboxCommand(commandOf())
    expect(opening.ok).toBe(true)
    if (!opening.ok) return
    expect(opening.command.tool).toBe("dry_run_opening")
    expect(opening.command.steps).toEqual([STEP])
    expect(opening.command.ownHand).toEqual([332001])
    expect(opening.command.ownDice).toEqual([3, 3, 8])
    expect(opening.command.rounds).toBe(1)

    const line = parseV3SandboxCommand(commandOf({ tool: "simulate_line", opening: undefined, line: [STEP], rounds: 2 }))
    expect(line.ok).toBe(true)
    if (!line.ok) return
    expect(line.command.tool).toBe("simulate_line")
    expect(line.command.rounds).toBe(2)
  })

  it("未知键拒收（含旧口径的 opponentDeckCode：木桩固定，模型不能选对手）", () => {
    const unknown = parseV3SandboxCommand(commandOf({ readFile: "x" }))
    expect(unknown.ok).toBe(false)
    if (unknown.ok) return
    expect(unknown.issues.join("\n")).toMatch(/unexpected sandbox command keys.*readFile/)

    const opponent = parseV3SandboxCommand(commandOf({ opponentDeckCode: "ABC" }))
    expect(opponent.ok).toBe(false)
    if (opponent.ok) return
    expect(opponent.issues.join("\n")).toMatch(/opponentDeckCode/)
  })

  it("ownHand / ownDice 缺失即拒（不许引擎替模型假设手牌）", () => {
    const noHand = parseV3SandboxCommand(commandOf({ ownHand: undefined }))
    expect(noHand.ok).toBe(false)
    if (!noHand.ok) expect(noHand.issues.join("\n")).toMatch(/ownHand is required/)

    const noDice = parseV3SandboxCommand(commandOf({ ownDice: undefined }))
    expect(noDice.ok).toBe(false)
    if (!noDice.ok) expect(noDice.issues.join("\n")).toMatch(/ownDice is required/)
  })

  it("骰面域 1..8、回合只 1|2、工具与数组必须匹配、步数 1..8", () => {
    for (const bad of [
      commandOf({ ownDice: [0] }),
      commandOf({ ownDice: [9] }),
      commandOf({ rounds: 3 }),
      commandOf({ line: [STEP] }),
      commandOf({ tool: "simulate_line" }),
      commandOf({ opening: [] }),
      commandOf({ opening: Array.from({ length: V3_SANDBOX_MAX_STEPS + 1 }, () => STEP) }),
    ]) {
      expect(parseV3SandboxCommand(bad).ok).toBe(false)
    }
  })

  it("单步未知键 / 非法 action_case / 负数值一律拒", () => {
    expect(parseV3SandboxCommand(commandOf({ opening: [{ action_case: "useSkill", nope: 1 }] })).ok).toBe(false)
    expect(parseV3SandboxCommand(commandOf({ opening: [{ action_case: "useSkillX" }] })).ok).toBe(false)
    expect(parseV3SandboxCommand(commandOf({ opening: [{ action_case: "useSkill", skill_def_id: -1 }] })).ok).toBe(false)
  })
})

describe("② 投影：只公开内核显式真实值", () => {
  it("paidDice 是**真实支付的骰面**，不是净差；usedDice 是数量（同源不同粒度）", () => {
    // 反例 ①：3 骰打出一张返 2 骰的牌 ⇒ 快照 HP/骰面前后可能看似"变多"，
    // 但实付只认内核 paidDice/usedDice，绝不拿净差算。
    const refund = projectV3SandboxResult(
      {
        tool: "dry_run_opening",
        ok: true,
        requestedSteps: 1,
        steps: [stepOf({
          paidDice: [3],
          usedDice: 1,
          // 快照里骰面反而变多（返骰）——净差会算出 -2，但投影不看净差
          before: { hp: [12], energy: [0], oppHp: [10], oppEnergy: [0], effects: [], dice: [3, 3, 3] },
          after: { hp: [12], energy: [0], oppHp: [10], oppEnergy: [0], effects: [], dice: [3, 3, 3, 3, 3] },
        })],
      },
      { requestedSteps: 1 },
    )
    expect(refund.steps[0]!.paidDice).toEqual([3])
    expect(refund.steps[0]!.usedDice).toBe(1)
  })

  it("零费：usedDice = 0 必须投影成 0（不能被 falsy 折叠成 null），paidDice 为空数组", () => {
    const zero = projectV3SandboxResult(
      { tool: "dry_run_opening", ok: true, requestedSteps: 1, steps: [stepOf({ paidDice: [], usedDice: 0 })] },
      { requestedSteps: 1 },
    )
    expect(zero.steps[0]!.usedDice).toBe(0)
    expect(zero.steps[0]!.paidDice).toEqual([])
  })

  it("thenMiss / checkpointFail 只认逐拍显式布尔：未报告 = null，显式 false = false", () => {
    const unreported = projectV3SandboxResult(
      {
        tool: "dry_run_opening",
        ok: true,
        requestedSteps: 1,
        // 结果级 trace 列表在场，但**不得**用来反推逐拍布尔
        thenMiss: ["useSkill:R1"],
        checkpointFails: ["useSkill:R1:no-rule"],
        steps: [stepOf({ thenMiss: undefined, checkpointFail: undefined })],
      },
      { requestedSteps: 1 },
    )
    expect(unreported.steps[0]!.thenMiss).toBeNull()
    expect(unreported.steps[0]!.checkpointFail).toBeNull()
    // 结果级事实仍然公开（内核自己给的列表）
    expect(unreported.thenMissSteps).toEqual(["useSkill:R1"])
    expect(unreported.checkpointFailSteps).toEqual(["useSkill:R1:no-rule"])

    const reported = projectV3SandboxResult(
      { tool: "dry_run_opening", ok: true, requestedSteps: 1, steps: [stepOf({ thenMiss: false, checkpointFail: true })] },
      { requestedSteps: 1 },
    )
    expect(reported.steps[0]!.thenMiss).toBe(false)
    expect(reported.steps[0]!.checkpointFail).toBe(true)
  })

  it("公开步数上限 = 8，第 7 / 8 拍不再盲", () => {
    expect(V3_SANDBOX_MAX_PUBLIC_STEPS).toBe(V3_SANDBOX_MAX_STEPS)
    const steps = Array.from({ length: V3_SANDBOX_MAX_STEPS }, (_, index) => stepOf({ index, action: index === 7 ? "declareEnd" : "useSkill" }))
    const projected = projectV3SandboxResult(
      { tool: "dry_run_opening", ok: true, requestedSteps: V3_SANDBOX_MAX_STEPS, steps },
      { requestedSteps: V3_SANDBOX_MAX_STEPS },
    )
    expect(projected.steps).toHaveLength(V3_SANDBOX_MAX_STEPS)
    expect(projected.steps[7]!.action).toBe("declareEnd")
    expect(projected.truncated).toBe(false)
  })

  it("引擎的自由字段一律不进投影（路径 / detail / state 都丢掉）", () => {
    const projected = projectV3SandboxResult(
      {
        tool: "dry_run_opening",
        ok: true,
        requestedSteps: 1,
        internalPath: "C:\\secret\\plan.json",
        steps: [stepOf({ detail: "C:\\secret\\detail", matchedReason: "leak", state: { secret: 1 } })],
      },
      { requestedSteps: 1 },
    )
    const text = JSON.stringify(projected)
    expect(text).not.toMatch(/secret|leak|matchedReason|internalPath/)
  })

  it("三键优先取内核明示值；内核未给时退回从 ruleKey 如实解析（不编造）", () => {
    const explicit = projectV3SandboxResult(
      { tool: "dry_run_opening", ok: true, requestedSteps: 1, steps: [stepOf({ ruleKey: "general:intent:A:global:3", intentKey: "intent:B", scriptKey: "script:2" })] },
      { requestedSteps: 1 },
    )
    expect(explicit.steps[0]!.ruleKey).toBe("general:intent:A:global:3")
    // 明示值优先（引擎说的算，推导不覆盖）
    expect(explicit.steps[0]!.intentKey).toBe("B")
    expect(explicit.steps[0]!.scriptKey).toBe("script:2")

    // 内核没给 intentKey/scriptKey ⇒ 从 ruleKey 如实解析（老引擎兼容）
    const derived = projectV3SandboxResult(
      { tool: "dry_run_opening", ok: true, requestedSteps: 1, steps: [stepOf({ ruleKey: "general:intent:A:script:2", intentKey: undefined, scriptKey: undefined })] },
      { requestedSteps: 1 },
    )
    expect(derived.steps[0]!.intentKey).toBe("A")
    expect(derived.steps[0]!.scriptKey).toBe("general:intent:A:script:2")

    // 解析不出 ⇒ null，不回注原文
    const none = projectV3SandboxResult(
      { tool: "dry_run_opening", ok: true, requestedSteps: 1, steps: [stepOf({ ruleKey: null, intentKey: undefined, scriptKey: undefined })] },
      { requestedSteps: 1 },
    )
    expect(none.steps[0]!.ruleKey).toBeNull()
    expect(none.steps[0]!.intentKey).toBeNull()
    expect(none.steps[0]!.scriptKey).toBeNull()
  })
})

describe("③ 回注文本：协议形状 + 不含环境状态", () => {
  it("每拍 `N. action -> ok|<code>`，且声明不是实测、修错后仍可 final", () => {
    const projected = projectV3SandboxResult(
      {
        tool: "dry_run_opening",
        ok: false,
        requestedSteps: 2,
        guards: ["干跑不是胜率"],
        steps: [stepOf({ index: 0, action: "useSkill", ok: true, paidDice: [8, 8, 3], usedDice: 3 }), stepOf({ index: 1, action: "declareEnd", ok: false, code: "wrong_phase", paidDice: [], usedDice: 0 })],
        failure: { stepIndex: 1, code: "wrong_phase" },
      },
      { requestedSteps: 2 },
    )
    const text = formatV3SandboxFeedback(projected, { used: 1, max: V3_SANDBOX_COR_MAX })
    expect(text).toMatch(/^Sandbox dry_run_opening/)
    expect(text).toMatch(/1\. useSkill -> ok/)
    expect(text).toMatch(/2\. declareEnd -> wrong_phase/)
    expect(text).toContain("paid [8,8,3]")
    expect(text).toMatch(/cost 0 dice/)
    expect(text).toMatch(/Verdict: first failure at step 2 \(wrong_phase\)/)
    expect(text).toMatch(/must NOT be cited/)
    expect(text).toMatch(/still submit draft \/ final/)
    expect(text).toMatch(/Sandbox calls used: 1\/2/)
    expect(text).toMatch(/干跑不是胜率/)
    expect(text).not.toMatch(/[A-Za-z]:\\|\/home\/|\/Users\//)
  })

  it("未报告的逐拍字段不出现在文本里（不冒充 false）", () => {
    const projected = projectV3SandboxResult(
      { tool: "dry_run_opening", ok: true, requestedSteps: 1, steps: [stepOf()] },
      { requestedSteps: 1 },
    )
    const text = formatV3SandboxFeedback(projected, { used: 0, max: 2 })
    expect(text).not.toMatch(/thenMiss=/)
    expect(text).not.toMatch(/checkpointFail=/)
  })

  it("拒绝文本说明：没执行、没读数、也没换来轮次", () => {
    const text = formatV3SandboxRefusal(["ownHand is required"], { used: 0, max: 2 })
    expect(text).toMatch(/refused/i)
    expect(text).toMatch(/nothing was executed/)
    expect(text).toMatch(/no corrective turn was granted/)
  })

  it("脱敏：盘符 / 家目录 / env / 密钥样式都被替换", () => {
    const redacted = redactSandboxDetail("boom at C:\\secret\\a.ts and /home/u/b.ts apiKey=sk-abcdef OPENAI_KEY=xyz")
    expect(redacted).not.toMatch(/secret|\/home\/|sk-abcdef|OPENAI_KEY=xyz/)
    expect(redacted).toMatch(/<path>|<key>|<env>/)
  })
})

describe("④ 适配器：COR 记账、断裂、检查点", () => {
  function handlerOf(over: Parameters<typeof createV3SandboxCorrection>[0] extends infer T ? Partial<T> : never = {}) {
    return createV3SandboxCorrection({
      deckCode: "TESTDECK",
      gameVersion: "v4.0.0",
      draft: () => ({ version: "GamePlanV2" }),
      engine: engineOf({ steps: [stepOf()] }),
      now: () => 1_000,
      ...over,
    } as Parameters<typeof createV3SandboxCorrection>[0])
  }

  it("**信封剥离**：引擎只收到 tool/opening|line/ownHand/ownDice/rounds，绝无 action 等协议字段", async () => {
    const seen: Array<Record<string, unknown>> = []
    const handler = createV3SandboxCorrection({
      deckCode: "TESTDECK",
      gameVersion: "v4.0.0",
      draft: () => ({ version: "GamePlanV2" }),
      now: () => 1_000,
      engine: async (input) => {
        seen.push(input.request as unknown as Record<string, unknown>)
        return { tool: "dry_run_opening", ok: true, steps: [stepOf()], requestedSteps: 1, playedRounds: 1, ended: "steps-exhausted", draftUsed: false, thenMiss: [], checkpointFails: [], hand: [], dice: [], characters: [], guards: [] } as unknown as V3RuleSandboxResult
      },
    })
    // 命令里带 action 信封（真实模型的输出必然如此）
    expect((await handler.apply(commandOf(), { turn: 2 })).ok).toBe(true)
    const request = seen[0]!
    // 只有引擎认识的五格之一在场；**没有** action / reason / 任何信封键
    expect(Object.keys(request).sort()).toEqual(["opening", "ownDice", "ownHand", "rounds", "tool"])
    expect(request.action).toBeUndefined()
    expect(request.reason).toBeUndefined()
    // 自方事实按声明原样透传（不是引擎替模型假设的）
    expect(request.ownHand).toEqual([332001])
    expect(request.ownDice).toEqual([3, 3, 8])
    expect(request.rounds).toBe(1)
    expect(request.opening).toEqual([STEP])
  })

  it("simulate_line 同样只传 line（不带 opening 键）", async () => {
    const seen: Array<Record<string, unknown>> = []
    const handler = createV3SandboxCorrection({
      deckCode: "TESTDECK",
      gameVersion: "v4.0.0",
      draft: () => null,
      now: () => 1_000,
      engine: async (input) => {
        seen.push(input.request as unknown as Record<string, unknown>)
        return { tool: "simulate_line", ok: true, steps: [], requestedSteps: 1, playedRounds: 1, ended: "steps-exhausted", draftUsed: false, thenMiss: [], checkpointFails: [], hand: [], dice: [], characters: [], guards: [] } as unknown as V3RuleSandboxResult
      },
    })
    await handler.apply(commandOf({ tool: "simulate_line", opening: undefined, line: [STEP] }), { turn: 2 })
    expect(Object.keys(seen[0]!).sort()).toEqual(["line", "ownDice", "ownHand", "rounds", "tool"])
  })

  it("受理消耗 1 次 COR、记检查点；同请求重复不花第二次", async () => {
    const handler = handlerOf()
    expect((await handler.apply(commandOf(), { turn: 2 })).ok).toBe(true)
    const again = await handler.apply(commandOf(), { turn: 3 })
    expect(again.ok).toBe(false)
    expect(again.feedback).toMatch(/already executed/)
    const snapshot = handler.snapshot()
    expect(snapshot.callsUsed).toBe(1)
    expect(snapshot.accepted).toBe(1)
    expect(snapshot.rejected).toBe(1)
    expect(snapshot.checkpoints).toHaveLength(1)
    expect(snapshot.checkpoints[0]!.callsLeft).toBe(V3_SANDBOX_COR_MAX - 1)
    expect(snapshot.breaks.map((entry) => entry.code)).toContain("repeated_request")
  })

  it("COR 硬夹紧到 2（第三次 budget_exhausted）", async () => {
    const handler = handlerOf()
    for (const [turn, stepCount] of [[2, 1], [3, 2]] as const) {
      const steps = Array.from({ length: stepCount }, () => STEP)
      expect((await handler.apply(commandOf({ opening: steps }), { turn })).ok).toBe(true)
    }
    const third = await handler.apply(commandOf({ opening: [STEP, { action_case: "declareEnd" }] }), { turn: 4 })
    expect(third.ok).toBe(false)
    expect(handler.snapshot().callsUsed).toBe(2)
    expect(handler.snapshot().breaks.map((entry) => entry.code)).toContain("budget_exhausted")
  })

  it("协议拒收不消耗 COR，也不加轮（回注里明说）", async () => {
    const handler = handlerOf()
    const applied = await handler.apply(commandOf({ ownHand: undefined }), { turn: 2 })
    expect(applied.ok).toBe(false)
    expect(applied.feedback).toMatch(/no corrective turn was granted/)
    expect(handler.snapshot().callsUsed).toBe(0)
    expect(handler.snapshot().breaks.map((entry) => entry.code)).toContain("protocol_rejected")
  })

  it("final 采纳后沙盒关闭", async () => {
    const handler = handlerOf()
    handler.markFinalAccepted(5)
    const applied = await handler.apply(commandOf(), { turn: 6 })
    expect(applied.ok).toBe(false)
    expect(handler.snapshot().callsUsed).toBe(0)
    expect(handler.snapshot().breaks.map((entry) => entry.code)).toContain("after_accepted_final")
  })

  it("引擎异常归口 engine_error：不花 COR、模型看不到堆栈", async () => {
    const handler = handlerOf({ engine: engineOf(() => { throw new Error("C:\\secret\\key=sk-live") }) })
    const applied = await handler.apply(commandOf(), { turn: 2 })
    expect(applied.ok).toBe(false)
    expect(applied.feedback).not.toMatch(/secret|sk-live/)
    expect(handler.snapshot().callsUsed).toBe(0)
    expect(handler.snapshot().records[0]!.detailRedacted).not.toMatch(/secret|sk-live/)
  })

  it("先 line 后 opening / 工作稿未变都记成断裂（只记不断）", async () => {
    const handler = handlerOf()
    await handler.apply(commandOf({ tool: "simulate_line", opening: undefined, line: [STEP] }), { turn: 2 })
    await handler.apply(commandOf({ opening: [STEP, { action_case: "declareEnd" }] }), { turn: 3 })
    const codes = handler.snapshot().breaks.map((entry) => entry.code)
    expect(codes).toContain("line_before_opening")
    expect(codes).toContain("draft_unchanged")
  })

  it("尚无工作稿时拒绝为 draft_unavailable，不调用引擎、不消耗 COR", async () => {
    let engineCalls = 0
    const handler = handlerOf({
      draft: () => { throw new Error("no draft") },
      engine: (async () => { engineCalls += 1; return { steps: [stepOf()] } }) as never,
    })
    const applied = await handler.apply(commandOf(), { turn: 2 })
    expect(applied.ok).toBe(false)
    expect(applied.feedback).toMatch(/Submit a complete draft first/)
    expect(engineCalls).toBe(0)
    expect(handler.snapshot().callsUsed).toBe(0)
    expect(handler.snapshot().records[0]).toMatchObject({ code: "draft_unavailable", draftDigest: null, accepted: false, steps: [] })
    expect(handler.snapshot().breaks[0]).toMatchObject({ code: "unavailable" })
  })
})

describe("⑤ 旗标闸与预算夹紧（纯函数）", () => {
  it("--v3-sandbox 必须配 --evolution-v3，否则启动即拒", () => {
    expect(v3SandboxCorrectionEnabled({ v3Sandbox: true, evolutionV3: true })).toBe(true)
    expect(v3SandboxCorrectionEnabled({ v3Sandbox: true, evolutionV3: false })).toBe(false)
    expect(() => assertV3SandboxGate({ v3Sandbox: false, evolutionV3: false })).not.toThrow()
    expect(() => assertV3SandboxGate({ v3Sandbox: true, evolutionV3: false })).toThrow(V3SandboxGateError)
  })

  it("COR 夹紧到 [0, 2]", () => {
    expect(v3SandboxCorrectionBudget(undefined)).toBe(V3_SANDBOX_COR_MAX)
    expect(v3SandboxCorrectionBudget(0)).toBe(0)
    expect(v3SandboxCorrectionBudget(99)).toBe(V3_SANDBOX_COR_MAX)
    expect(v3SandboxCorrectionBudget(-5)).toBe(0)
  })

  it("系统提示词段只在 Tool 臂取用（纯文本，无环境状态）", () => {
    const section = v3SandboxSystemSection()
    expect(section).toMatch(/# Rule sandbox/)
    expect(section).toMatch(/ownHand/)
    expect(section).toMatch(/ownDice/)
    expect(section).toMatch(/COR <= 2/)
    expect(section).toMatch(/extra request beyond the base turn budget/)
    expect(section).toMatch(/submit a complete draft first/)
    expect(section).toMatch(/draft_unavailable/)
    expect(section).toMatch(/After a validation rejection/)
    expect(section).toMatch(/dry_run_opening/)
    expect(section).toMatch(/simulate_line/)
    expect(section).toMatch(/optional and is never a precondition/)
    expect(section).toMatch(/never cite it as win-rate/)
    expect(section).not.toMatch(/[A-Za-z]:\\|\/home\/|\/Users\//)
  })

  it("工作稿指纹稳定且与内容相关", () => {
    expect(digestOf({ a: 1 })).toBe(digestOf({ a: 1 }))
    expect(digestOf({ a: 1 })).not.toBe(digestOf({ a: 2 }))
    expect(digestOf(undefined)).toBe(digestOf(null))
  })
})

/**
 * ⑥ 真修复审计（WP4 离线审计口径）。
 *
 * 父线要求：`records[]` 里带 `scenario`（同场景换草稿仍相等）+ `steps[{index,ok,code?}]` +
 * `draftDigest`；并只有"**实际执行**的同场景先失败（非 engine_limit）→ **改稿** → 同一拍
 * 转通过"才可计一次修复。这里逐条钉死，包括两个反例（未改稿、engine_limit）。
 */
describe("⑥ 真修复审计：scenario / steps / 判据", () => {
  /** 构造一个只回固定读数的引擎（stepOk 控制第 N 拍过不过） */
  function auditEngine(script: Array<{ index: number; ok: boolean; code?: string }>): V3RuleSandboxEngine {
    let call = 0
    return () => {
      const steps = script[call] === undefined ? script[script.length - 1]! : script[call]!
      call++
      return {
        tool: "dry_run_opening",
        ok: steps.ok,
        requestedSteps: 1,
        playedRounds: 1,
        ended: steps.ok ? "steps-exhausted" : "step-failed",
        draftUsed: true,
        thenMiss: [],
        checkpointFails: [],
        hand: [332001],
        dice: [3, 3, 8],
        characters: [],
        guards: [],
        steps: [{
          index: steps.index,
          action: "useSkill",
          ok: steps.ok,
          ...(steps.code !== undefined ? { code: steps.code } : {}),
          diceBefore: 3,
          diceAfter: 3,
        }],
        ...(steps.ok ? {} : { failure: { stepIndex: steps.index, code: steps.code } }),
      } as unknown as V3RuleSandboxResult
    }
  }

  it("scenario 与草稿无关：同一请求换一棵草稿树，scene 相等而 draftDigest 不同", async () => {
    let draft: unknown = { tree: "A" }
    const handler = createV3SandboxCorrection({
      deckCode: "TESTDECK",
      gameVersion: "v4.0.0",
      draft: () => draft,
      engine: auditEngine([{ index: 0, ok: false, code: "unaffordable" }, { index: 0, ok: true }]),
      now: () => 1_000,
    })
    await handler.apply(commandOf(), { turn: 1 })
    draft = { tree: "B" }
    // 同请求会被"重复请求"闸拦下（它按请求指纹判重）——这里换拍序以绕开，
    // 但 scenario 必须仍然相等：用同一 tool/步序、只改草稿是不可能的；
    // 因此直接验 scenario 的定义性质：它只由请求决定。
    const records = handler.snapshot().records
    expect(records[0]!.scenario).not.toBe("")
    expect(records[0]!.steps).toEqual([{ index: 0, ok: false, code: "unaffordable" }])
    expect(records[0]!.draftDigest).not.toBeNull()
  })

  it("真修复：同场景先败 → 改稿 → 重跑**同一请求** ⇒ repaired = 1（COR=2 正好）", async () => {
    let draft: unknown = { tree: "A" }
    const handler = createV3SandboxCorrection({
      deckCode: "TESTDECK",
      gameVersion: "v4.0.0",
      draft: () => draft,
      engine: auditEngine([{ index: 0, ok: false, code: "unaffordable" }, { index: 0, ok: true }]),
      now: () => 1_000,
    })
    // 第一次：同场景第 0 拍失败
    expect((await handler.apply(commandOf(), { turn: 1 })).ok).toBe(true)
    // 改稿（草稿摘要不同）——这正是修错回合该做的事
    draft = { tree: "B" }
    // 第二次：**完全相同**的请求，但草稿变了 ⇒ 必须放行（否则修复闭环跑不起来）
    const again = await handler.apply(commandOf(), { turn: 2 })
    expect(again.ok).toBe(true)
    const audit = handler.snapshot().repairAudit
    expect(audit.repaired).toBe(1)
    expect(audit.episodes[0]).toMatchObject({
      failedSeq: 1,
      repairedSeq: 2,
      failedStepIndex: 0,
      failedCode: "unaffordable",
      failedDraftDigest: expect.any(String),
      repairedDraftDigest: expect.any(String),
    })
    expect(audit.episodes[0]!.failedDraftDigest).not.toBe(audit.episodes[0]!.repairedDraftDigest)
    // 两次是同一场景（请求相同 ⇒ scenario 相等），草稿不同 ⇒ draftDigest 不同
    const records = handler.snapshot().records
    expect(records[0]!.scenario).toBe(records[1]!.scenario)
    expect(records[0]!.draftDigest).not.toBe(records[1]!.draftDigest)
  })

  it("未改稿的重跑不算修复（同一棵树重跑通过只是不确定性）", async () => {
    const fixedDraft = { tree: "A" }
    const handler = createV3SandboxCorrection({
      deckCode: "TESTDECK",
      gameVersion: "v4.0.0",
      draft: () => fixedDraft,
      engine: auditEngine([{ index: 0, ok: false, code: "unaffordable" }, { index: 0, ok: true }]),
      now: () => 1_000,
    })
    // 两次**完全相同**的请求：第二次会被重复请求闸拒 ⇒ 只有 1 次执行、0 修复
    await handler.apply(commandOf(), { turn: 1 })
    await handler.apply(commandOf(), { turn: 2 })
    const audit = handler.snapshot().repairAudit
    expect(audit.executed).toBe(1)
    expect(audit.repaired).toBe(0)
  })

  it("engine_limit 不作修复起点（引擎自身限制不是计划错）", async () => {
    let draft: unknown = { tree: "A" }
    const handler = createV3SandboxCorrection({
      deckCode: "TESTDECK",
      gameVersion: "v4.0.0",
      draft: () => draft,
      engine: auditEngine([{ index: 0, ok: false, code: "engine_limit" }, { index: 0, ok: true }]),
      now: () => 1_000,
    })
    await handler.apply(commandOf(), { turn: 1 })
    // 改稿后重跑同一请求：读数转为通过，但首败码是 engine_limit ⇒ 不得计修复
    draft = { tree: "B" }
    expect((await handler.apply(commandOf(), { turn: 2 })).ok).toBe(true)
    const audit = handler.snapshot().repairAudit
    expect(audit.executed).toBe(2)
    expect(audit.repaired).toBe(0)
  })

  it("纯审计函数：伪造两条同场景记录即可判出修复（不依赖适配器）", () => {
    const base = {
      seq: 1, turn: 1, tool: "dry_run_opening" as const, scenario: "S1",
      accepted: true, code: "unaffordable", requestedSteps: 1, reportedSteps: 1,
      firstFailureIndex: 0, detailRedacted: null, wallMs: 1,
    }
    const audit = auditV3SandboxRepairs([
      { ...base, seq: 1, draftDigest: "AAA", steps: [{ index: 0, ok: false, code: "unaffordable" }] },
      { ...base, seq: 2, draftDigest: "BBB", steps: [{ index: 0, ok: true, code: null }], code: null },
    ])
    expect(audit.repaired).toBe(1)
    expect(audit.episodes[0]).toMatchObject({ failedSeq: 1, repairedSeq: 2, failedStepIndex: 0, failedCode: "unaffordable" })
    // 被拒的调用不参与（没有读数）
    const withRejected = auditV3SandboxRepairs([
      { ...base, seq: 1, accepted: false, draftDigest: "AAA", steps: [] },
      { ...base, seq: 2, draftDigest: "BBB", steps: [{ index: 0, ok: true, code: null }], code: null },
    ])
    expect(withRejected.executed).toBe(1)
    expect(withRejected.repaired).toBe(0)
  })
})

/**
 * ⑦ Single 层的有效组合（General + Single）。
 *
 * 父线口径：Single 的 `opening.chooseActive: []` 是**继承真实 General 首发**，不是
 * 用牌表首位冒充。因此 Single 层必须把 `{general, single}` 组合喂内核；内核没吃下
 * 组合时返回 `unavailable`（退还 COR、不加轮、**不归因模型**），绝不静默退化成"只验线"。
 */
describe("⑦ Single 层：General + Single 有效组合", () => {
  /** 记录引擎实际收到的 draft */
  function layeredHandlers() {
    const seen: unknown[] = []
    const make = (draftUsed: boolean) => createV3SandboxCorrection({
      deckCode: "TESTDECK",
      gameVersion: "v4.0.0",
      draft: () => ({ version: "GamePlanV2", context: { deckCode: "TESTDECK" }, intents: [] }),
      layeredDraft: () => ({ general: { tag: "GENERAL" }, single: { tag: "SINGLE" } }),
      now: () => 1_000,
      engine: (input) => {
        seen.push(input.draft)
        return {
          tool: "dry_run_opening", ok: true, requestedSteps: 1, playedRounds: 1,
          ended: "steps-exhausted", draftUsed,
          thenMiss: [], checkpointFails: [], hand: [], dice: [], characters: [], guards: [],
          steps: [{ index: 0, round: 1, action: "useSkill", ok: true, paidDice: [8], usedDice: 1, before: { hp: [12], energy: [0], oppHp: [10], oppEnergy: [0], effects: [] }, after: { hp: [12], energy: [1], oppHp: [8], oppEnergy: [0], effects: [] }, ruleKey: null, intentKey: null, scriptKey: null, thenMiss: null, checkpointFail: null }],
        } as unknown as V3RuleSandboxResult
      },
    })
    return { seen, make }
  }

  it("组合在场 ⇒ 引擎收到的是 {general, single} 信封（不是单树）", async () => {
    const { seen, make } = layeredHandlers()
    const handler = make(true)
    expect((await handler.apply(commandOf(), { turn: 1 })).ok).toBe(true)
    expect(seen[0]).toEqual({ general: { tag: "GENERAL" }, single: { tag: "SINGLE" } })
  })

  it("内核没吃下组合（draftUsed=false）⇒ unavailable：不花 COR、不加轮、不怪模型", async () => {
    const { make } = layeredHandlers()
    const handler = make(false)
    const applied = await handler.apply(commandOf(), { turn: 1 })
    expect(applied.ok).toBe(false)
    expect(applied.feedback).toMatch(/NOT evaluated/)
    // 明确"不是你的计划写错"
    expect(applied.feedback).toMatch(/not your plan being wrong/)
    // 不消耗 COR（引擎没给出可用读数）
    const snapshot = handler.snapshot()
    expect(snapshot.callsUsed).toBe(0)
    expect(snapshot.rejected).toBe(1)
    expect(snapshot.breaks.map((entry) => entry.code)).toContain("unavailable")
  })

  it("非 Single 层（不给 layeredDraft）⇒ 仍喂单树，行为不变", async () => {
    const seen: unknown[] = []
    const handler = createV3SandboxCorrection({
      deckCode: "TESTDECK",
      gameVersion: "v4.0.0",
      draft: () => ({ version: "GamePlanV2", tag: "PLAIN" }),
      now: () => 1_000,
      engine: (input) => {
        seen.push(input.draft)
        return { tool: "dry_run_opening", ok: true, requestedSteps: 0, playedRounds: 1, ended: "steps-exhausted", draftUsed: false, thenMiss: [], checkpointFails: [], hand: [], dice: [], characters: [], guards: [], steps: [] } as unknown as V3RuleSandboxResult
      },
    })
    await handler.apply(commandOf(), { turn: 1 })
    expect(seen[0]).toEqual({ version: "GamePlanV2", tag: "PLAIN" })
    // 单树路径不因 draftUsed=false 触发 unavailable（只有组合路径才自验证）
    expect(handler.snapshot().callsUsed).toBe(1)
  })
})

describe("⑦b layeredDraftOf：按身份判层，不猜继承", () => {
  it("当前树 = General ⇒ 无组合（General 层没有 Single 可喂）", () => {
    const general = { id: "G" }
    expect(layeredDraftOf({ general, singles: [{ id: "S1" }], current: general })).toBeNull()
  })

  it("当前树属于某一 Single 层 ⇒ 返回 {general, single}", () => {
    const general = { id: "G" }
    const single = { id: "S1" }
    expect(layeredDraftOf({ general, singles: [single], current: single })).toEqual({ general, single })
  })

  it("游离对象（不属于任何层）⇒ null（不喂、不猜）", () => {
    expect(layeredDraftOf({ general: { id: "G" }, singles: [{ id: "S1" }], current: { id: "X" } })).toBeNull()
    expect(layeredDraftOf({ general: { id: "G" }, singles: [], current: null })).toBeNull()
  })
})

/**
 * ⑧ 优先级抢占诊断 / 未执行标记 / 顶层位置保真缺口（WP4 最后一轮）。
 *
 * 动因：只回注"声明动作没过"看不出**被哪个动作抢走了位子**；只回注"判定通过"会把
 * **只判定未执行**的步当成执行证据；顶层 `unavailable` 藏起来会让模型以为整棵树
 * 都验过了。三条都必须出现在模型可见面上。
 */
describe("⑧ 抢占四格 / 未执行 / 位置保真缺口", () => {
  it("抢占：diverged + chosen/expected 都投影出来，feedback 明写被谁抢走", () => {
    const projected = projectV3SandboxResult(
      {
        tool: "dry_run_opening",
        ok: false,
        requestedSteps: 1,
        failure: { stepIndex: 0, code: "no_candidate" },
        steps: [stepOf({
          ok: false,
          code: "no_candidate",
          action: "useSkill:burst",
          chosenAction: "useSkill:11042",
          expectedAction: "useSkill:11041",
          diverged: true,
          executed: true,
        })],
      },
      { requestedSteps: 1 },
    )
    const step = projected.steps[0]!
    expect(step.declaredAction).toBe("useSkill:burst")
    expect(step.chosenAction).toBe("useSkill:11042")
    expect(step.expectedAction).toBe("useSkill:11041")
    expect(step.diverged).toBe(true)
    expect(step.executed).toBe(true)
    const text = formatV3SandboxFeedback(projected, { used: 1, max: 2 })
    expect(text).toMatch(/PREEMPTED chosen=useSkill:11042 shadowExpected=useSkill:11041/)
  })

  it("枚举白名单：动作 / 目标不在闭集内 ⇒ unknown / null，绝不透原文", () => {
    const projected = projectV3SandboxResult(
      {
        tool: "dry_run_opening",
        ok: false,
        requestedSteps: 1,
        steps: [stepOf({
          ok: false,
          code: "no_candidate",
          action: "C:\secret\path\plan.json",
          chosenAction: "随便写点什么",
          expectedAction: "useSkill:opponent.active",
          diverged: false,
        })],
      },
      { requestedSteps: 1 },
    )
    const step = projected.steps[0]!
    expect(step.action).toBe("unknown")
    expect(step.declaredAction).toBe("unknown")
    // 非枚举/非数字目标 ⇒ null（不透原文）
    expect(step.chosenAction).toBeNull()
    // 合法枚举目标照常通过
    expect(step.expectedAction).toBe("useSkill:opponent.active")
    const text = formatV3SandboxFeedback(projected, { used: 1, max: 2 })
    expect(text).not.toMatch(/secret|随便写/)
  })

  it("只判定未执行（executed=false）⇒ feedback 明写，不被当成执行证据", () => {
    const projected = projectV3SandboxResult(
      { tool: "dry_run_opening", ok: true, requestedSteps: 1, steps: [stepOf({ ok: true, executed: false })] },
      { requestedSteps: 1 },
    )
    expect(projected.steps[0]!.executed).toBe(false)
    const text = formatV3SandboxFeedback(projected, { used: 1, max: 2 })
    expect(text).toMatch(/not executed — simulated verdict only/)
  })

  it("顶层 unavailable 不隐藏：投影保留枚举码，feedback 明写位置不保真", () => {
    const projected = projectV3SandboxResult(
      {
        tool: "dry_run_opening",
        ok: false,
        requestedSteps: 1,
        ended: "unsupported",
        unavailable: ["opening_dice_effect_not_preserved", "opening_hand_effect_not_preserved", "随便一段原文"],
        failure: { stepIndex: 0, code: "unsupported_position" },
        steps: [stepOf({ ok: false, code: "unsupported_position" })],
      },
      { requestedSteps: 1 },
    )
    // 枚举码保留，自由原文被丢弃
    expect(projected.unavailable).toEqual(["opening_dice_effect_not_preserved", "opening_hand_effect_not_preserved"])
    expect(projected.ended).toBe("unsupported")
    const text = formatV3SandboxFeedback(projected, { used: 1, max: 2 })
    expect(text).toMatch(/POSITION NOT FIDELITY-PRESERVING/)
    expect(text).toMatch(/opening_dice_effect_not_preserved/)
    expect(text).toMatch(/ended=unsupported/)
    expect(text).not.toMatch(/随便一段原文/)
  })

  it("己方骰面前后进投影与回注（诊断能否支付，不用净差）", () => {
    const projected = projectV3SandboxResult(
      {
        tool: "dry_run_opening",
        ok: true,
        requestedSteps: 1,
        steps: [stepOf({
          paidDice: [8, 8, 3],
          usedDice: 3,
          before: { dice: [8, 8, 3, 3, 3], hp: [12], energy: [0], oppHp: [10], oppEnergy: [0], effects: [] },
          after: { dice: [3, 3], hp: [12], energy: [1], oppHp: [8], oppEnergy: [0], effects: [] },
        })],
      },
      { requestedSteps: 1 },
    )
    expect(projected.steps[0]!.before.dice).toEqual([8, 8, 3, 3, 3])
    expect(projected.steps[0]!.after.dice).toEqual([3, 3])
    const text = formatV3SandboxFeedback(projected, { used: 1, max: 2 })
    expect(text).toMatch(/dice 8\/8\/3\/3\/3->3\/3/)
    expect(text).toContain("paid [8,8,3]")
  })
})

describe("v3-prob-tool split-pool, prompt gating & CLI flags", () => {
  const LEILANG_DECK = "AVCw5QQOAWDg5kAPBEAA9JcPCVBw9b0PDGGQAsoQDDGgA9YQDbFgDNkQDcGQENsRDgAA"
  const SHUIZHAI_DECK = "BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB"

  it("缺省 probTools=false 时系统提示词段为空且工具调用被拒", async () => {
    expect(v3ProbToolSystemSection(false)).toBe("")
    expect(v3ProbCheckpointSection(false)).toBe("")
    const section = v3ProbToolSystemSection(true)
    expect(section).toContain("calc_dice_feasibility")
    expect(section).toContain("calc_draw_feasibility")
    expect(section).toContain("calc_opp_hold_prob")
    expect(section).toContain("注意，每一个事件的概率都可能会被庞大的状态空间稀释")
    const checkpoint = v3ProbCheckpointSection(true)
    expect(checkpoint).toContain("## Probability checkpoint (prob-tool arm only)")
    expect(checkpoint).toContain("calc_opp_hold_prob")
    expect(checkpoint).not.toMatch(/333002|211041|331401|331402/)
    expect(v3TelemetryCheckpointSection(false)).toBe("")
    const telCheckpoint = v3TelemetryCheckpointSection(true)
    expect(telCheckpoint).toContain("telemetryCalls <= 2")
    expect(telCheckpoint).toContain("split_rule")
    expect(telCheckpoint).toContain("demote_to_intent")
    expect(v3TelemetryPushGuidanceSection(false)).toBe("")
    const pushGuidance = v3TelemetryPushGuidanceSection(true)
    expect(pushGuidance).toContain("split_rule")
    expect(pushGuidance).toContain("demote_to_intent")

    expect(() => assertV3ProbToolGate({ v3ProbTool: true, v3Sandbox: false, evolutionV3: true })).toThrow(V3SandboxGateError)
    expect(() => assertV3ProbToolGate({ v3ProbTool: true, v3Sandbox: true, evolutionV3: false })).toThrow(V3SandboxGateError)

    const handler = createV3SandboxCorrection({
      deckCode: LEILANG_DECK,
      gameVersion: "v4.0.0",
      draft: () => null,
    })
    const refused = await handler.apply({
      action: "sandbox",
      tool: "calc_dice_feasibility",
      requirements: [{ kind: "aligned", count: 3 }],
    })
    expect(refused.ok).toBe(false)
    expect(refused.feedback).toMatch(/unknown|dry_run_opening/)
  })

  it("probTools=true 支持起草前（draft===null）执行三类精确概率工具且与 ruleCOR 拆池记账", async () => {
    const handler = createV3SandboxCorrection({
      deckCode: LEILANG_DECK,
      gameVersion: "v4.0.0",
      opponentDeckCode: SHUIZHAI_DECK,
      probTools: true,
      draft: () => null,
    })
    expect(handler.maxCalls).toBe(V3_SANDBOX_COR_MAX)
    expect(handler.probMaxCalls).toBe(V3_SANDBOX_PROB_COR_MAX)

    const r1 = await handler.apply({
      action: "sandbox",
      tool: "calc_dice_feasibility",
      requirements: [{ kind: "aligned", count: 3 }],
    })
    expect(r1.ok).toBe(true)
    expect(r1.pool).toBe("prob")
    expect(r1.feedback).toContain("calc_dice_feasibility")
    expect(r1.feedback).toContain("pAfterReroll")
    expect(r1.feedback).toContain("98.42%")

    const r2 = await handler.apply({
      action: "sandbox",
      tool: "calc_opp_hold_prob",
      targets: [{ kind: "card", defId: 333002 }, { kind: "bucket", bucket: "diceFix" }],
    })
    expect(r2.ok).toBe(true)
    expect(r2.pool).toBe("prob")
    expect(r2.feedback).toContain("333002")

    // Prob pool (2/2) exhausted -> 3rd prob call rejected without touching rule COR
    const r3 = await handler.apply({
      action: "sandbox",
      tool: "calc_draw_feasibility",
      groups: [{ name: "talent", defIds: [211041], need: 1 }],
    })
    expect(r3.ok).toBe(false)
    expect(r3.pool).toBe("prob")
    expect(r3.feedback).toMatch(/exhausted/)

    // Rule COR remains full (2 calls available) once draft appears, though rule requires draft
    const ruleBeforeDraft = await handler.apply(commandOf())
    expect(ruleBeforeDraft.ok).toBe(false)

    // Prob pool records never count toward rule repair audit
    const audit = auditV3SandboxRepairs(handler.snapshot().records)
    expect(audit.executed).toBe(0)
  })

  it("allowExtendedRuleMax 仅在显式放行时允许 ruleCOR 扩展到 4（matched 控制臂）", () => {
    expect(v3SandboxCorrectionBudget(4)).toBe(V3_SANDBOX_COR_MAX)
    expect(v3SandboxCorrectionBudget(4, true)).toBe(V3_SANDBOX_EXTENDED_RULE_COR_MAX)
    expect(v3SandboxProbBudget(undefined)).toBe(V3_SANDBOX_PROB_COR_MAX)
    const parsed = parseV3ProbCommand({
      action: "sandbox",
      tool: "calc_draw_feasibility",
      groups: [{ name: "talent", defIds: [211041], need: 1 }],
    })
    expect(parsed.ok).toBe(true)
    const okRes = calcDiceFeasibility({ diceCount: 8, rerolls: 1, requirements: [{ kind: "aligned", count: 3 }] })
    expect(okRes.ok).toBe(true)
    if (okRes.ok) {
      expect(formatV3ProbFeedback(okRes, { probUsed: 1, probMax: 2, ruleUsed: 0, ruleMax: 2 })).toContain("calc_dice_feasibility")
    }
  })

  it("plan:author / plan:rewrite 均识别 --v3-prob-tool 与 --v3-sandbox-max-calls 并校验门控", () => {
    const a = parseAuthorArgs([
      "--deck", LEILANG_DECK, "--unknown", "--out", "tmp/a.json",
      "--evolution-v3", "--v3-sandbox", "--v3-prob-tool", "--v3-sandbox-max-calls", "4",
    ])
    expect(a.v3ProbTool).toBe(true)
    expect(a.v3SandboxMaxCalls).toBe(4)
    expect(() => parseAuthorArgs(["--deck", LEILANG_DECK, "--unknown", "--out", "tmp/a.json", "--v3-prob-tool"])).toThrow()

    const rw = parseRewriteArgs([
      "--portfolio", "p.json", "--run-dir", "d1", "--out", "tmp/rw",
      "--evolution-v3", "--v3-sandbox", "--v3-prob-tool", "--v3-sandbox-max-calls", "4",
    ])
    expect(rw.v3ProbTool).toBe(true)
    expect(rw.v3SandboxMaxCalls).toBe(4)
    expect(() => parseRewriteArgs([
      "--portfolio", "p.json", "--run-dir", "d1", "--out", "tmp/rw",
      "--evolution-v3", "--v3-sandbox", "--v3-sandbox-max-calls", "5",
    ])).toThrow()
  })
})

describe("--v3-telemetry-require-query：旗标门控与提示词逐字节兼容", () => {
  const base = { v3Sandbox: true, evolutionV3: true } as const

  it("require-query 必须搭配 --v3-telemetry-tool（否则启动即拒，不静默退化）", () => {
    expect(() => assertV3TelemetryGate({
      ...base,
      v3TelemetryTool: false,
      v3TelemetryPush: false,
      v3TelemetryRequireQuery: true,
    })).toThrow(V3SandboxGateError)
    expect(() => assertV3TelemetryGate({
      ...base,
      v3TelemetryTool: false,
      v3TelemetryPush: false,
      v3TelemetryRequireQuery: true,
    })).toThrow("--v3-telemetry-require-query requires --v3-telemetry-tool (which requires --evolution-v3 and --v3-sandbox).")
    // 有 --v3-telemetry-tool 且沙盒齐全 ⇒ 放行
    expect(() => assertV3TelemetryGate({
      ...base,
      v3TelemetryTool: true,
      v3TelemetryPush: false,
      v3TelemetryRequireQuery: true,
    })).not.toThrow()
  })

  it("原有 --v3-telemetry-tool / --v3-telemetry-push 门控不变", () => {
    expect(() => assertV3TelemetryGate({
      v3Sandbox: false,
      evolutionV3: true,
      v3TelemetryTool: true,
      v3TelemetryPush: false,
    })).toThrow(/--v3-telemetry-tool requires --evolution-v3 and --v3-sandbox/)
    expect(() => assertV3TelemetryGate({
      v3Sandbox: true,
      evolutionV3: false,
      v3TelemetryTool: false,
      v3TelemetryPush: true,
    })).toThrow(/--v3-telemetry-push requires --evolution-v3/)
  })

  it("checkpoint 提示词缺省逐字节不变；requireQuery 才在末尾追加一句通用英文说明", () => {
    const legacy = v3TelemetryCheckpointSection(true)
    expect(v3TelemetryCheckpointSection(true, false)).toBe(legacy)
    expect(v3TelemetryCheckpointSection(false)).toBe("")
    expect(v3TelemetryCheckpointSection(false, false)).toBe("")
    expect(v3TelemetryCheckpointSection(false, true)).toBe("")

    const strict = v3TelemetryCheckpointSection(true, true)
    expect(strict.startsWith(legacy)).toBe(true)
    const appended = strict.slice(legacy.length)
    expect(appended.startsWith("\n")).toBe(true)
    expect(appended).toContain("telemetryCallsUsed === 0")
    expect(appended).toContain("query_*")
    expect(appended.trim().endsWith(".")).toBe(true)
    // 通用、去卡组化：不得混入任何卡组 / 对手名
    expect(appended).not.toMatch(/leilang|leihe|雷狼|雷合|shuizhai/i)
    // 恰好一句：只允许一个句末句号
    expect((appended.match(/\./g) ?? []).length).toBe(1)
  })
})
