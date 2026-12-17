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
 * WP4：Tool 组（`v3-tool` / `v3-me-tool`）的**离线端到端系统验收**。
 *
 * ## 被测链路（生产代码，没有把产物直接塞进输出目录的旁路）
 *
 * | 层 | 模块 | 本测试怎么用 |
 * |---|---|---|
 * | 规则沙盒（真引擎） | `plan-oneshot/v3-rule-sandbox.ts` | 真 `@gi-tcg/core` 的 `Game` + 真牌表 + 真动作表 |
 * | CLI 修错适配器 | `plan-oneshot/cli/v3-sandbox-correction.ts` | 按 harness 口径 `apply(raw)`：协议 → 引擎 → 投影 → 回注 → COR 记账 |
 * | 种群算子 | `evolution/v3-population-operators.ts` | `toolArm` + `sandbox` 端口（crossover / ME2）；`metaInsight` 恒不开放 |
 * | 模型传输 | 生产 `chatCompletion` + loopback 端点 | 只有 `OPENAI_BASE_URL` 指向本机；回复**按上一轮真实回注即时生成** |
 *
 * ## 三条判据
 *
 * 1. **真实沙盒响应导致修正**：第二轮的回复是上一轮回注的**函数**（解析回注里的逐拍判定，
 *    据此改骰闸）。静态脚本证明不了因果，所以端点按请求即时生成而不是回放数组。
 * 2. **相同输入 Mental 无工具结果**：同一剧本、同一副牌、同一棵草稿树，不给端口 ⇒
 *    模型拿不到任何 `## 沙盒结果`，产出停在**未修正**的骰闸。
 * 3. **ME1 不触发**：`metaInsight`（只读诊断）收到沙盒命令也**不派发**，只回注拒绝理由。
 *
 * ## 费用与隔离
 *
 * 全程 0 付费：端点只绑 `127.0.0.1`、模型名是离线 smoke 模型、没有 `maxCny`／供应商白名单、
 * 没有预算台账；沙盒本身是进程内纯规则结算（不读文件、不发请求、不碰 H 池）。
 */

import { spawnSync } from "node:child_process"
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest"
import {
  V3_RULE_SANDBOX_SEED,
  runV3RuleSandbox,
  v3RuleSandboxRequestIssues,
} from "../v3-rule-sandbox.js"
import {
  V3_SANDBOX_COR_MAX,
  createV3SandboxCorrection,
  formatV3SandboxFeedback,
  projectV3SandboxResult,
  type V3RuleSandboxEngine,
  type V3SandboxCorrectionHandler,
} from "../cli/v3-sandbox-correction.js"
import {
  V3_INSIGHT_MAPPING_SCHEMA,
  V3_META_INSIGHT_SCHEMA,
  createChatCompletionPort,
  createV3PopulationOperators,
  type V3MetaInsight,
  type V3OperatorParent,
  type V3OperatorRuleSandboxPort,
  type V3PopulationOperators,
} from "./v3-population-operators.js"
import {
  V3_SANDBOX_DECK,
  V3_SANDBOX_GAME_VERSION,
  V3_SANDBOX_MODEL,
  buildSandboxDraft,
  sandboxCommandOf,
  sandboxDeckFacts,
  sandboxLineOf,
  sandboxOwnDice,
  sandboxOwnHand,
  sandboxThoughtSummary,
  startScriptedChatServer,
  type ScriptedChatServer,
} from "./v3-sandbox-cli-fixture.js"
import { BudgetLedger } from "./v3-budget.js"
import { acceptV3PortfolioArtifact, createV3Actors } from "./v3-actors.js"
import type { V3Artifact } from "./v3-cycle.js"

const facts = sandboxDeckFacts()
const draft = buildSandboxDraft({ facts })
const line = sandboxLineOf(facts)
const servers: ScriptedChatServer[] = []
const envBackup: Record<string, string | undefined> = {}

beforeAll(() => {
  // 生产传输：只把端点指向本机假服务；不配任何付费面（无 maxCny、无白名单、无台账）
  const values: Record<string, string | undefined> = {
    OPENAI_BASE_URL: "http://127.0.0.1:9", // 每个用例各自改成本次端点
    OPENAI_API_KEY: "offline-test-placeholder-key",
    OPENAI_MODEL: V3_SANDBOX_MODEL,
    GI_V3_BUDGET_DIR: undefined,
  }
  for (const [key, value] of Object.entries(values)) {
    envBackup[key] = process.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close()
})

afterAll(() => {
  for (const [key, value] of Object.entries(envBackup)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

// ── ① 规则沙盒：真引擎、真读数、确定性 ────────────────────────────────────────

describe("① 规则沙盒走真引擎（不是桩）", () => {
  it("草稿树真的可装载（沙盒不会退化成只验线）", async () => {
    const result = await runV3RuleSandbox({
      deckCode: V3_SANDBOX_DECK,
      gameVersion: V3_SANDBOX_GAME_VERSION,
      draft,
      request: { tool: "dry_run_opening", opening: line, ownHand: sandboxOwnHand(facts), ownDice: sandboxOwnDice(), rounds: 1 },
    })
    // planArm 是"草稿树影子臂真的启用"的机械证据（当前口径：draft 不可装载直接拒）
    expect(result.planArm).toBe(true)
    expect(result.tool).toBe("dry_run_opening")
    expect(result.steps.length).toBeGreaterThan(0)
  })

  it("回注的每一步都是引擎事实（骰数 / 血量 / 命中规则键），不是评价", async () => {
    const result = await runV3RuleSandbox({
      deckCode: V3_SANDBOX_DECK,
      gameVersion: V3_SANDBOX_GAME_VERSION,
      draft,
      request: { tool: "dry_run_opening", opening: line, ownHand: sandboxOwnHand(facts), ownDice: sandboxOwnDice(), rounds: 1 },
    })
    const first = result.steps[0]!
    expect(first.index).toBe(0)
    expect(typeof first.action).toBe("string")
    // **实付**是显式字段（`paidDice` = 回给引擎的那一份 `usedDice`），不是前后净差：
    // 打牌会返骰、调和会补骰，净差为 0 不等于免费（这正是负责人点出的那个坑）。
    expect(Array.isArray(first.paidDice)).toBe(true)
    for (const face of first.paidDice) expect(face).toBeGreaterThanOrEqual(1)
    // 步只要真的执行了，就必须带前后公开盘面（真引擎的读数，不是构造出来的）
    expect(first.before.hp.length).toBeGreaterThan(0)
    expect(first.after.hp.length).toBe(first.before.hp.length)
    expect(first.before.round).toBeGreaterThanOrEqual(0)
    expect(first.after.round).toBeGreaterThanOrEqual(first.before.round)
    // 口径护栏原样随结果返回（防模型把干跑当实测）
    expect(result.guards.join(" ")).toMatch(/干跑|规则|胜率|木桩/)
    // **实付**必须显式可读：骰数不变 ≠ 免费（同一回合里可能有结算前后的两笔费用）
    const projected = projectV3SandboxResult(result, { requestedSteps: result.requestedSteps, tool: "dry_run_opening" })
    expect(projected.requestedSteps).toBe(3)
    // 每一步都得有合法/非法的机械判定（不是"看起来跑了"）
    expect(projected.steps.length).toBeGreaterThan(0)
    for (const step of projected.steps) expect(typeof step.ok).toBe("boolean")
  })

  it("同输入两次逐字节相同（确定性；固定沙盒种子）", async () => {
    const runOnce = async (): Promise<unknown> => await runV3RuleSandbox({
      deckCode: V3_SANDBOX_DECK,
      gameVersion: V3_SANDBOX_GAME_VERSION,
      draft,
      request: { tool: "simulate_line", line, ownHand: sandboxOwnHand(facts), ownDice: sandboxOwnDice(), rounds: 2 },
    })
    const once = await runOnce()
    const twice = await runOnce()
    expect(JSON.stringify(twice)).toBe(JSON.stringify(once))
    expect(V3_RULE_SANDBOX_SEED).toBe(20261204)
  })

  it("攻击面在请求面收口：读文件 / 对手私有面 / 超轮数 / 空线一律拒", () => {
    expect(v3RuleSandboxRequestIssues({ tool: "dry_run_opening", opening: line, ownHand: sandboxOwnHand(facts), ownDice: sandboxOwnDice(), opponentHand: [] }).join("\n"))
      .toMatch(/opponentHand|禁止键/)
    expect(v3RuleSandboxRequestIssues({ tool: "dry_run_opening", opening: line, ownHand: sandboxOwnHand(facts), ownDice: sandboxOwnDice(), rounds: 3 }).join("\n"))
      .toMatch(/rounds|1|2/)
    // 空线一律拒：文案由内核定（当前是「必须非空」），断言只钉"拒"这件事本身
    expect(v3RuleSandboxRequestIssues({ tool: "dry_run_opening", opening: [], ownHand: sandboxOwnHand(facts), ownDice: sandboxOwnDice() }).join("\n"))
      .toMatch(/必须非空|不能为空|must not be empty/)
    expect(v3RuleSandboxRequestIssues({ tool: "dry_run_opening", opening: line, ownHand: sandboxOwnHand(facts), ownDice: sandboxOwnDice(), readFile: "x" }).join("\n"))
      .toMatch(/readFile|禁止键/)
  })
})

// ── ② CLI 修错适配器：协议 → 真引擎 → 受限回注 → COR 记账 ───────────────────

describe("② 适配器把真沙盒接进修错回合", () => {
  function handlerOf(options: { draft?: () => unknown } = {}): V3SandboxCorrectionHandler {
    return createV3SandboxCorrection({
      deckCode: V3_SANDBOX_DECK,
      gameVersion: V3_SANDBOX_GAME_VERSION,
      draft: options.draft ?? (() => draft),
      now: () => 1_000,
    })
  }

  it("受理：真引擎读数被投影成受限回注，且消耗 1 次 COR", async () => {
    const handler = handlerOf()
    const applied = await handler.apply(sandboxCommandOf({ facts, steps: line }), { turn: 2 })
    expect(applied.ok).toBe(true)
    expect(applied.feedback).toContain("Sandbox dry_run_opening")
    expect(applied.feedback).toMatch(/Verdict:/)
    expect(applied.feedback).toMatch(/not a measured match|must NOT be cited/)
    expect(applied.feedback).toMatch(new RegExp(`Sandbox calls used: 1/${V3_SANDBOX_COR_MAX}`))
    // 引擎原始 detail / 路径 / 环境**不在**模型可见文本里
    expect(applied.feedback).not.toMatch(/[A-Za-z]:\\|\/home\/|\/Users\//)
    const snapshot = handler.snapshot()
    expect(snapshot.callsUsed).toBe(1)
    expect(snapshot.accepted).toBe(1)
    expect(snapshot.rejected).toBe(0)
    expect(snapshot.toolCalls.dry_run_opening).toBe(1)
    expect(snapshot.records[0]!.reportedSteps).toBeGreaterThan(0)
  })

  it("协议拒收：不执行引擎、不消耗 COR，回注逐条问题", async () => {
    const handler = handlerOf()
    const applied = await handler.apply(
      { ...sandboxCommandOf({ facts, steps: line }), readFile: "x" },
      { turn: 2 },
    )
    expect(applied.ok).toBe(false)
    expect(applied.feedback).toMatch(/refused/i)
    expect(applied.feedback).toMatch(/nothing was executed/)
    const snapshot = handler.snapshot()
    expect(snapshot.callsUsed).toBe(0)
    expect(snapshot.rejected).toBe(1)
    expect(snapshot.breaks.map((item) => item.code)).toContain("protocol_rejected")
  })

  it("缺 ownHand / ownDice 一律拒（干跑不许替模型假设手牌与骰面）", async () => {
    const handler = handlerOf()
    const applied = await handler.apply(
      { ...sandboxCommandOf({ facts, steps: line }), ownHand: undefined, ownDice: undefined },
      { turn: 2 },
    )
    expect(applied.ok).toBe(false)
    expect(applied.feedback).toMatch(/ownHand is required/)
    expect(applied.feedback).toMatch(/ownDice is required/)
    expect(handler.snapshot().callsUsed).toBe(0)
  })

  it("COR 硬夹紧到 2：第三次调用以 budget_exhausted 拒，记账不倒挂", async () => {
    expect(V3_SANDBOX_COR_MAX).toBe(2)
    const handler = handlerOf()
    const first = await handler.apply(sandboxCommandOf({ facts, steps: line.slice(0, 2) }), { turn: 2 })
    const second = await handler.apply(sandboxCommandOf({ facts, steps: line.slice(0, 3) }), { turn: 3 })
    const third = await handler.apply(sandboxCommandOf({ facts, steps: line.slice(0, 1) }), { turn: 4 })
    expect(first.ok).toBe(true)
    expect(second.ok).toBe(true)
    expect(third.ok).toBe(false)
    expect(third.feedback).toMatch(/budget exhausted|exhausted/i)
    const snapshot = handler.snapshot()
    expect(snapshot.callsUsed).toBe(2)
    expect(snapshot.breaks.map((item) => item.code)).toContain("budget_exhausted")
  })

  it("重复请求不花第二次 COR", async () => {
    const handler = handlerOf()
    const command = sandboxCommandOf({ facts, steps: line })
    expect((await handler.apply(command, { turn: 2 })).ok).toBe(true)
    const again = await handler.apply(command, { turn: 3 })
    expect(again.ok).toBe(false)
    expect(again.feedback).toMatch(/already executed|repeated|no second call/i)
    expect(handler.snapshot().callsUsed).toBe(1)
    expect(handler.snapshot().breaks.map((item) => item.code)).toContain("repeated_request")
  })

  it("final 被采纳后沙盒关闭（已采纳的树不再被干跑推翻）", async () => {
    const handler = handlerOf()
    handler.markFinalAccepted(5)
    const applied = await handler.apply(sandboxCommandOf({ facts, steps: line }), { turn: 6 })
    expect(applied.ok).toBe(false)
    expect(applied.feedback).toMatch(/already been accepted|closed/i)
    expect(handler.snapshot().callsUsed).toBe(0)
  })

  it("引擎异常被归口为 engine_error（不给模型看堆栈、不花 COR）", async () => {
    const engine: V3RuleSandboxEngine = () => {
      throw new Error("C:\\secret\\path\\engine blew up with apiKey=sk-xxx")
    }
    const handler = createV3SandboxCorrection({
      deckCode: V3_SANDBOX_DECK,
      gameVersion: V3_SANDBOX_GAME_VERSION,
      draft: () => draft,
      engine,
    })
    const applied = await handler.apply(sandboxCommandOf({ facts, steps: line }), { turn: 2 })
    expect(applied.ok).toBe(false)
    expect(applied.feedback).not.toMatch(/sk-xxx|secret/)
    expect(handler.snapshot().callsUsed).toBe(0)
    expect(handler.snapshot().breaks.map((item) => item.code)).toContain("engine_error")
  })
})

// ── ③ 生产传输的因果链：真端点 → 真算子 → 真内核 → 修正 ───────────────────────

/** 一条最小但**生产合法**的 Me 清单（算子只读 models / deckCode / gameVersion / arm） */
function meToolConfig(): Record<string, unknown> {
  return {
    schema: "plan-evolution-v3/1",
    runId: "wp4-sandbox-tool",
    arm: "v3-me-tool",
    gameVersion: V3_SANDBOX_GAME_VERSION,
    rounds: 1,
    deckCode: V3_SANDBOX_DECK,
    outDir: "output/v3/wp4",
    seedPoolsPath: "configs/seed-pools.json",
    publicOpponents: [{ id: "ref-a", deckCode: V3_SANDBOX_DECK, planPath: "refs/a.plan.json", planId: "aaaaaaaaaaa1" }],
    evolutionOpponents: [
      { id: "train", opponents: [{ id: "train-1", deckCode: V3_SANDBOX_DECK, planPath: "train/t1.plan.json", planId: "bbbbbbbbbbb1" }] },
    ],
    crn: { gamesPerOpponentPerRound: 2, seedsFromEvidencePool: true },
    caps: { games: 256, calls: 256, tokens: 4_000_000 },
    models: { author: { model: V3_SANDBOX_MODEL, maxTokens: 4096 } },
    metrics: { setPath: "configs/metric-set.json", metricIds: ["hp_adv_r1"] },
    population: { n0: 3, npop: 1, k: 3, neRounds: 1, meRounds: 1, pcStart: 0.7, pcEnd: 0.5 },
  }
}

/** ME1 的合法 MetaInsight（严格 schema、禁树、publicSummary ≥120 字） */
function goodInsight(): V3MetaInsight {
  return {
    schema: V3_META_INSIGHT_SCHEMA,
    convergence: "steady-improvement",
    strongComponents: ["setup 意图的 3 骰元素技能在所有候选里都被保留"],
    blindSpots: ["没有候选处理对手 R1 提前结束回合的分支"],
    directions: [{ id: "D1", name: "按手牌劈开局", rationale: "两个强候选的开局单元几乎相同，说明已在单一轴上收敛", changes: ["重写 opening.chooseActive"] }],
    publicSummary: `当前处于稳步改进但已在单一开局轴上收敛：${"说明".repeat(80)}`,
  } as V3MetaInsight
}

/**
 * 把**上一轮真实回注**变成下一步的骰闸。
 *
 * 这是"响应导致修正"的因果钩子：骰闸只取决于回注里逐拍 `-> ok` 的条数。回注是引擎算的，
 * 所以只要断言产物里的骰闸等于本函数的输出，就等价于断言"这条修正来自真实沙盒读数"。
 * 输出刻意**不等于**草稿树原本的 3（`5` 或 `4`），否则"没修正"也能蒙过断言。
 */
function diceGateFromFeedback(feedback: string): number {
  const okSteps = feedback.split("\n").filter((text) => /->\s*ok\b/.test(text)).length
  return okSteps >= 2 ? 5 : 4
}

/** 生产沙盒端口：算子 `run({command, draft})` → 真内核 → 受限回注文本 */
function kernelPortOf(counters: { runs: number; drafts: unknown[]; texts: string[] }): V3OperatorRuleSandboxPort {
  const port: V3OperatorRuleSandboxPort = {
    tools: ["dry_run_opening", "simulate_line"],
    async run({ command, draft: workingDraft }) {
      counters.runs += 1
      counters.drafts.push(workingDraft)
      // 协议归一：算子把整份命令文档（含 `action`）原样交给端口，而内核的请求键是闭集
      // （`tool/opening/line/ownHand/ownDice/rounds/reason/opponentDeckCode`）。端口是
      // 两层之间的接缝，剥离协议信封是它的职责——这也是生产接线必须做的那一步。
      const { action: _envelope, ...engineRequest } = command.request as Record<string, unknown>
      const engineResult = await runV3RuleSandbox({
        deckCode: V3_SANDBOX_DECK,
        gameVersion: V3_SANDBOX_GAME_VERSION,
        draft: workingDraft,
        request: engineRequest as never,
      })
      const projected = projectV3SandboxResult(engineResult, {
        requestedSteps: engineResult.requestedSteps,
        tool: command.tool as "dry_run_opening" | "simulate_line",
      })
      const text = formatV3SandboxFeedback(projected, { used: counters.runs, max: V3_SANDBOX_COR_MAX })
      counters.texts.push(text)
      return { ok: projected.ok, text }
    },
  }
  return port
}

/** ME2 的合法载荷（一棵原生 V2，落实 D1 方向） */
function me2PayloadOf(insight: V3MetaInsight, gate: number): Record<string, unknown> {
  return {
    schema: V3_INSIGHT_MAPPING_SCHEMA,
    variants: [
      {
        fromInsight: [insight.directions[0]!.id],
        variantNote: "按手牌条件劈开局：把骰闸按干跑读数重钉",
        thoughtSummary: sandboxThoughtSummary(),
        plan: buildSandboxDraft({ facts, diceGate: gate, author: "wp4-me2-from-sandbox" }),
      },
    ],
  }
}

describe("③ v3-me-tool：真端点 + 真算子 + 真内核 ⇒ 沙盒读数导致修正", () => {
  it("ME2 的工具调用真的跑了引擎，第二次回复被该读数改写（因果链）", async () => {
    const insight = goodInsight()
    const command = sandboxCommandOf({ facts, steps: line })
    const server = await startScriptedChatServer({
      reply: ({ turnIndex, lastUser }) => turnIndex === 0
        ? JSON.stringify(command)
        // 第二轮的骰闸**读自上一轮回注**：这就是"响应导致修正"
        : JSON.stringify(me2PayloadOf(insight, diceGateFromFeedback(lastUser))),
    })
    servers.push(server)
    process.env.OPENAI_BASE_URL = server.url

    const counters = { runs: 0, drafts: [] as unknown[], texts: [] as string[] }
    const operators = createV3PopulationOperators({
      config: meToolConfig() as never,
      llm: createChatCompletionPort(),
      ownCardFaces: "己方卡面（夹具）",
      sandbox: kernelPortOf(counters),
      toolArm: true,
    })

    const hStar: V3OperatorParent = {
      planId: "c".repeat(64),
      plan: buildSandboxDraft({ facts, diceGate: 3, author: "h-star" }) as never,
      readings: "当前全局最优",
    }
    const result = await operators.insightMappingRaw({ insight, ownCardFaces: "己方卡面（夹具）", hStar })

    // ① 真引擎真的跑了，且影子跑的是真实草稿
    expect(counters.runs).toBe(1)
    expect(counters.texts).toHaveLength(1)
    expect(counters.texts[0]).toMatch(/Sandbox dry_run_opening/)
    expect(counters.texts[0]).toMatch(/->\s*(ok|[a-z_]+)/)
    expect(counters.texts[0]).toMatch(/not a measured match|must NOT be cited/)

    // ② 产出被生产判据接受，且骰闸 = 回注的函数（不是草稿树原来的 3）
    const variant = result.variants[0]!
    const firstRule = (variant.plan.rules as { when: { value: number }[] }[])[0]!
    const expectedGate = diceGateFromFeedback(server.requests[1]!.lastUser)
    expect(firstRule.when[0]!.value).toBe(expectedGate)
    expect(firstRule.when[0]!.value).not.toBe(3)
    // 把真实回注打进测试输出：报告与排障都直接读这段引擎事实
    const evidenceLines = counters.texts[0]!.split("\n").slice(0, 4).join("\n")
    process.stdout.write(`\n[wp4-evidence] real engine readout:\n${evidenceLines}\n`)
    // ③ 模型确实看到了生产形状的回注段
    const observed = server.requests.filter((request) => request.lastUser.includes("## 沙盒结果"))
    expect(observed.length).toBeGreaterThan(0)
    expect(server.requests.length).toBeGreaterThanOrEqual(2)
    // ④ 传输面干净：只打 /chat/completions 的 POST，模型名是离线 smoke 模型
    expect(server.rejectedPathCount).toBe(0)
    expect(server.rejectedMethodCount).toBe(0)
    for (const request of server.requests) expect(request.model).toBe(V3_SANDBOX_MODEL)
  }, 120_000)

  it("相同剧本下 Mental 对照：无端口 ⇒ 无沙盒结果，产出停在未修正的骰闸", async () => {
    const insight = goodInsight()
    const command = sandboxCommandOf({ facts, steps: line })
    const server = await startScriptedChatServer({
      reply: ({ turnIndex, lastUser }) => turnIndex === 0
        ? JSON.stringify(command)
        : JSON.stringify(me2PayloadOf(insight, diceGateFromFeedback(lastUser))),
    })
    servers.push(server)
    process.env.OPENAI_BASE_URL = server.url

    const operators = createV3PopulationOperators({
      config: meToolConfig() as never,
      llm: createChatCompletionPort(),
      ownCardFaces: "己方卡面（夹具）",
      // **不传 sandbox**：这就是 Mental 臂在算子层的机械差别
    })

    const result = await operators.insightMappingRaw({ insight, ownCardFaces: "己方卡面（夹具）", hStar: null })

    expect(server.requests.some((request) => /没有沙盒|沙盒请求被拒/.test(request.lastUser))).toBe(true)
    expect(server.requests.some((request) => request.lastUser.includes("## 沙盒结果"))).toBe(false)
    const firstRule = (result.variants[0]!.plan.rules as { when: { value: number }[] }[])[0]!
    expect(firstRule.when[0]!.value).toBe(4)
  }, 120_000)
})

// ── ④ ME1 不派发；crossover 面在 Tool 臂同样派发 ─────────────────────────

describe("④ ME1 不派发；crossover 面在 Tool 臂同样派发", () => {
  it("metaInsight 收到沙盒命令 ⇒ 不派发，只回注拒绝理由，产物仍是合法 MetaInsight", async () => {
    const insight = goodInsight()
    const server = await startScriptedChatServer({
      reply: ({ turnIndex }) => turnIndex === 0
        ? JSON.stringify(sandboxCommandOf({ facts, steps: line }))
        : JSON.stringify(insight),
    })
    servers.push(server)
    process.env.OPENAI_BASE_URL = server.url

    const counters = { runs: 0, drafts: [] as unknown[], texts: [] as string[] }
    const operators: V3PopulationOperators = createV3PopulationOperators({
      config: meToolConfig() as never,
      llm: createChatCompletionPort(),
      ownCardFaces: "己方卡面（夹具）",
      sandbox: kernelPortOf(counters),
      toolArm: true,
    })

    const result = await operators.metaInsightRaw({ compressedHistory: "TH/F/ERR/h* 压缩历史（夹具）" })

    // ME1 的沙盒预算恒 0 ⇒ 引擎一次都没跑
    expect(counters.runs).toBe(0)
    expect(server.requests.some((request) => /没有沙盒|沙盒请求被拒|只读诊断|不接受/.test(request.lastUser))).toBe(true)
    expect(server.requests.some((request) => request.lastUser.includes("## 沙盒结果"))).toBe(false)
    expect(result.convergence).toBe("steady-improvement")
    expect(result.directions.map((direction) => direction.id)).toEqual(["D1"])
  }, 120_000)

  it("crossover 面在 Tool 臂也真的派发（读出真实引擎事实后才判静态契约）", async () => {
    const parentA: V3OperatorParent = {
      planId: "a".repeat(64),
      plan: buildSandboxDraft({ facts, diceGate: 3, author: "parent-a" }) as never,
      readings: "R1 满能率 0.5",
    }
    const parentB: V3OperatorParent = {
      planId: "b".repeat(64),
      plan: buildSandboxDraft({ facts, diceGate: 4, author: "parent-b" }) as never,
      readings: "中残局更稳",
    }
    const server = await startScriptedChatServer({
      reply: ({ turnIndex }) => turnIndex === 0
        ? JSON.stringify(sandboxCommandOf({ facts, steps: line }))
        // 第二轮故意给一棵不合约的树，让循环以静态判据收口；此前的派发已经发生
        : JSON.stringify({ schema: "v3-crossover/1", plan: { version: "GamePlanV2", rules: [] } }),
    })
    servers.push(server)
    process.env.OPENAI_BASE_URL = server.url

    const counters = { runs: 0, drafts: [] as unknown[], texts: [] as string[] }
    const operators = createV3PopulationOperators({
      config: meToolConfig() as never,
      llm: createChatCompletionPort(),
      ownCardFaces: "己方卡面（夹具）",
      sandbox: kernelPortOf(counters),
      toolArm: true,
    })

    const error = await operators.crossoverRaw({ parentA, parentB }).catch((thrown: unknown) => thrown)

    // 派发真的发生了，且影子跑的是 parentA（crossover 的调用点口径）
    expect(counters.runs).toBe(1)
    expect(counters.drafts[0]).toBe(parentA.plan)
    expect(server.requests.some((request) => request.lastUser.includes("## 沙盒结果"))).toBe(true)
    // 失败原因是静态契约（不是"本臂没有沙盒"）
    expect(error).toBeInstanceOf(Error)
    expect(String((error as Error).message)).toMatch(/static-check|crossover|schema|plan/i)
    expect(String((error as Error).message)).not.toMatch(/没有沙盒模拟/)
  }, 120_000)

  it("命令里的 ownHand / ownDice 来自真实牌表（不是编出来的 id）", () => {
    const hand = sandboxOwnHand(facts)
    const dice = sandboxOwnDice()
    expect(hand).toEqual([facts.keyCard])
    expect(dice).toHaveLength(8)
    expect(dice.every((face) => face >= 1 && face <= 8)).toBe(true)
  })
})

// ── ⑤ 费用 / 隔离 / 泄漏审计（工具臂不得把成本或隐私面带上）────────────────────

describe("⑤ 费用 0、不碰付费与 H/V、沙盒计数可见", () => {
  it("整条工具链的模型派发只打 loopback，且模型名恒为离线 smoke 模型", async () => {
    const insight = goodInsight()
    const command = sandboxCommandOf({ facts, steps: line })
    const server = await startScriptedChatServer({
      reply: ({ turnIndex, lastUser }) => turnIndex === 0
        ? JSON.stringify(command)
        : JSON.stringify(me2PayloadOf(insight, diceGateFromFeedback(lastUser))),
    })
    servers.push(server)
    process.env.OPENAI_BASE_URL = server.url

    const counters = { runs: 0, drafts: [] as unknown[], texts: [] as string[] }
    const operators = createV3PopulationOperators({
      config: meToolConfig() as never,
      llm: createChatCompletionPort(),
      ownCardFaces: "己方卡面（夹具）",
      sandbox: kernelPortOf(counters),
      toolArm: true,
    })
    await operators.insightMappingRaw({
      insight,
      ownCardFaces: "己方卡面（夹具）",
      hStar: { planId: "d".repeat(64), plan: draft as never, readings: "h*" },
    })

    // ① 端点是 loopback（不是任何真实供应商）
    expect(server.url.startsWith("http://127.0.0.1:")).toBe(true)
    expect(server.requests.length).toBeGreaterThan(0)
    // ② 模型名恒为离线 smoke 模型 ⇒ 没有真实供应商路由
    for (const request of server.requests) expect(request.model).toBe(V3_SANDBOX_MODEL)
    // ③ 走的是生产传输（`/chat/completions` 的 POST），没有别的路径/方法
    expect(server.rejectedPathCount).toBe(0)
    expect(server.rejectedMethodCount).toBe(0)
    for (const request of server.requests) {
      expect(request.path).toBe("/chat/completions")
      expect(request.method).toBe("POST")
    }
    // ④ 沙盒是进程内纯规则结算：引擎不发起任何网络请求（端点只收到模型那两次）
    expect(server.requests.length).toBe(2)
    // ⑤ 沙盒计数可见（Tool 臂调用 1 次；Mental 臂为 0 由 ③ 的对照覆盖）
    expect(counters.runs).toBe(1)
    process.stdout.write(`\n[wp4-sandbox] sandboxCalls=${counters.runs} modelCalls=${server.requests.length} endpoint=${server.url}\n`)
  }, 120_000)

  it("提示词与回注里没有 V/H 池 id、没有对手私有面", async () => {
    const insight = goodInsight()
    const server = await startScriptedChatServer({
      reply: ({ turnIndex, lastUser }) => turnIndex === 0
        ? JSON.stringify(sandboxCommandOf({ facts, steps: line }))
        : JSON.stringify(me2PayloadOf(insight, diceGateFromFeedback(lastUser))),
    })
    servers.push(server)
    process.env.OPENAI_BASE_URL = server.url

    const operators = createV3PopulationOperators({
      config: meToolConfig() as never,
      llm: createChatCompletionPort(),
      ownCardFaces: "己方卡面（夹具）",
      sandbox: kernelPortOf({ runs: 0, drafts: [], texts: [] }),
      toolArm: true,
    })
    await operators.insightMappingRaw({
      insight,
      ownCardFaces: "己方卡面（夹具）",
      hStar: { planId: "e".repeat(64), plan: draft as never, readings: "h*" },
    })

    const transcript = server.requests.map((request) => request.messages.map((message) => message.content).join("\n")).join("\n")
    // 池 id 与旁档名是数据面痕迹：出现即泄漏（**键名**出现在"禁止"条款里是正确语义，不算）
    for (const token of ["\"heldout\"", "\"rating\"", "plan_eval"]) {
      expect(transcript.includes(token), `提示词里出现了 ${token}`).toBe(false)
    }
    // 分享码：**己方**牌表出现在提示词里是必要且正确的（模型要写 `context.deckCode`）；
    // 泄漏面是**对手**牌表。判据 = 长 base64 串只能是己方分享码或本用例自己注入的 planId。
    const ownPlanId = "e".repeat(64)
    const longTokens = (transcript.match(/[A-Za-z0-9+/]{40,}/g) ?? []).filter((token) => token.length >= 40)
    const foreign = [...new Set(longTokens.filter((token) => token !== V3_SANDBOX_DECK && token !== ownPlanId))]
    expect(foreign, `提示词里出现了来源不明的长串：${foreign.map((token) => token.slice(0, 24)).join(" | ")}`).toEqual([])
    // 沙盒回注只带"合法/费用"事实，不带胜率估计（计划 schema 自己的 `winRateEstimate`
    // 是合法字段，不在此列：只审 `## 沙盒结果` 那一段）
    const sandboxSections = server.requests
      .flatMap((request) => request.messages.map((message) => message.content))
      .filter((content) => content.includes("## 沙盒结果"))
      .map((content) => content.slice(content.indexOf("## 沙盒结果")))
    expect(sandboxSections.length).toBeGreaterThan(0)
    for (const section of sandboxSections) {
      // 不得给出**数值**胜率（`win rate 0.62` / `winRate: 0.6` 一类）
      expect(section).not.toMatch(/(win[ _-]?rate|胜率)\s*[:=]?\s*[0-9]\s*(\.\d+)?%?/i)
      // 正面语义：回注必须**声明**它不给胜率（口径护栏），这比"没出现"更强
      expect(section).toMatch(/不报胜率|不是实测|not a measured match/)
    }
    // 正面语义：工具协议**明确拒绝**对手私有面（Tool 臂该有的约束，不是缺失）
    expect(transcript).toMatch(/opponentHand|对手私有面|不读对手/)
  }, 120_000)
})

// ── ⑥ 真生产子进程：createV3Actors → author --v3-sandbox + 真 ledger ────────

/**
 * 这一节**不用**手工端口、也不用裸 `chatCompletion`：走生产适配器 `createV3Actors`，
 * 它按 `config.arm === "v3-tool"` 给子进程追加 `--v3-sandbox`（`v3-actors.ts:1110`），
 * 子进程内部的 `runner` 用**真 `runAgentLoop` + 真适配器 + 真内核**；模型请求走真
 * `chatCompletion`，只把 `OPENAI_BASE_URL` 指向 loopback 端点。账本是**真
 * `BudgetLedger`**（`GI_V3_BUDGET_DIR` 注入，每次派发都 `reserveCall`/`settleCall`）。
 *
 * 因此这一节能证明前几节证明不了的两件事：
 * 1. **真实付**：`ledger.totals.callsSettled` 与端点收到的派发次数相等且 > 0；
 * 2. **沙盒不新增付费轮**：`turns = 生产轮 + corGranted`（工具占用既有轮次）。
 */
describe("⑥ 生产子进程：createV3Actors → author --v3-sandbox（真 ledger 实付）", () => {
  /** 一条最小但生产合法的 V3 清单（Tool 单线臂：population 必须缺席） */
  function toolArmConfig(): Record<string, unknown> {
    return {
      schema: "plan-evolution-v3/1",
      runId: "wp4-tool-author",
      arm: "v3-tool",
      gameVersion: V3_SANDBOX_GAME_VERSION,
      rounds: 1,
      deckCode: V3_SANDBOX_DECK,
      outDir: "output/v3/wp4-author",
      seedPoolsPath: "configs/seed-pools.json",
      publicOpponents: [
        { id: "ref-a", deckCode: V3_SANDBOX_DECK, planPath: "refs/a.plan.json", planId: "a".repeat(12) },
      ],
      evolutionOpponents: [
        { id: "train", opponents: [{ id: "train-1", deckCode: V3_SANDBOX_DECK, planPath: "train/t1.plan.json", planId: "b".repeat(12) }] },
      ],
      crn: { gamesPerOpponentPerRound: 2, seedsFromEvidencePool: true },
      caps: { games: 256, calls: 64, tokens: 4_000_000 },
      models: { author: { model: V3_SANDBOX_MODEL, maxTokens: 8192 } },
      metrics: { setPath: "configs/metric-set.json", metricIds: ["hp_adv_r1"] },
    }
  }

  /** V3 条件多轴声明（`route_compare` 必须最先提交，否则首轮被烧掉） */
  function routeCompareV3Payload(): string {
    const opener = facts.openers[0]!
    const own = facts.initiativeSkills[opener]!
    const other = facts.openers[1]!
    const otherSkills = facts.initiativeSkills[other]!
    const axis = (id: string, second: number, keyCard?: number): Record<string, unknown> => ({
      id,
      ...(keyCard !== undefined ? { keyCard } : {}),
      actions: [{ kind: "useSkill", defId: own[0]! }, { kind: "useSkill", defId: second }],
      r1Dice: { start: 8, shared: [], branch: [{ on: "开局战技", dice: 3 }], totalSpent: 3, end: 5 },
      r1EndEnergy: [{ characterDefId: opener, energy: 1 }],
      rationale: `轴 ${id}：先用 ${opener} 的元素技能把附着挂在场上`,
      tradeoff: `轴 ${id} 放弃当回合两点骰，换取下一回合的行动权`,
    })
    return JSON.stringify({
      action: "route_compare",
      sharedPrefix: [],
      mainAxis: axis("main", own[1]!),
      branches: [axis("branch-a", otherSkills[0]!, facts.keyCard)],
    })
  }

  it("真子进程跑 route_compare → draft → sandbox → final：沙盒计 1 次、真账本实付 > 0、final 被读数修正", async () => {
    const root = mkdtempSync(join(tmpdir(), "wp4-tool-author-"))
    const budgetDir = join(root, "budget")
    const runDir = join(root, "run")
    const workspaceRoot = root
    await BudgetLedger.init({ dir: budgetDir, maxCalls: 64, maxGames: 256, maxTokens: 4_000_000 })

    const command = sandboxCommandOf({ facts, steps: line.slice(0, 2) })
    // 会话脚本：route_compare → draft（未修正骰闸 3）→ sandbox → final（骰闸 = 回注的函数）。
    // 两个阶段各自一条序列（mock 按 system+首条 user 分会话）：General 自带首发，
    // Single 层留空 `chooseActive` 以继承 General 首发（原样重述会被 portfolio 跨层判据拒）。
    const isSingleStage = (user: string): boolean => user.includes("# Opponent deck (known,")
    const server = await startScriptedChatServer({
      // General 与 Single 共用同一份 system：按 user 段分流才是一条子进程一条序列
      sessionKeyOf: ({ firstUser }) => (isSingleStage(firstUser) ? "author-single" : "author-general"),
      reply: ({ turnIndex, lastUser, messages }) => {
        const firstUser = messages.find((message) => message.role === "user")?.content ?? ""
        const inheritOpening = isSingleStage(firstUser)
        if (turnIndex === 0) return routeCompareV3Payload()
        if (turnIndex === 1) {
          return JSON.stringify({ action: "draft", plan: buildSandboxDraft({ facts, diceGate: 3, inheritOpening }) })
        }
        if (turnIndex === 2) return JSON.stringify(command)
        return JSON.stringify({
          action: "final",
          plan: buildSandboxDraft({ facts, diceGate: diceGateFromFeedback(lastUser), inheritOpening }),
        })
      },
    })
    servers.push(server)

    const actors = createV3Actors({
      config: toolArmConfig() as never,
      workspaceRoot,
      budgetDir,
      runDir,
      env: {
        ...process.env,
        GI_TCG_AUTHOR_ASSETS: "repository",
        OPENAI_BASE_URL: server.url,
        OPENAI_API_KEY: "offline-test-placeholder-key",
        OPENAI_MODEL: V3_SANDBOX_MODEL,
        GI_V3_BUDGET_DIR: budgetDir,
      },
      timeouts: { authorMs: 240_000, rewriteMs: 240_000, reflectMs: 240_000 },
    })

    const artifact = await actors.author()

    // ① 真子进程按生产契约落了可接受产物
    expect(artifact.portfolio).toContain("portfolio.r0.json")
    expect(artifact.behaviorId).toMatch(/^[0-9a-f]{64}$/)
    const accepted = await acceptV3PortfolioArtifact({
      manifestPath: join(runDir, "author", "portfolio.r0.json"),
      expectedGameVersion: V3_SANDBOX_GAME_VERSION,
    })
    expect(accepted.artifact.behaviorId).toBe(artifact.behaviorId)

    // ② 子进程真的开了沙盒：harness 旁档有 sandbox 段，且受理 1 次、追加 1 轮
    const harness = JSON.parse(
      readFileSync(join(runDir, "author", "stages", "general", "draft.json.harness.json"), "utf-8"),
    ) as { turns: number; sandbox?: { corMax: number; callsAccepted: number; callsRejected: number; corGranted: number; records: unknown[] } }
    expect(harness.sandbox, "Tool 臂的 harness 必须有 sandbox 段").toBeDefined()
    expect(harness.sandbox!.callsAccepted).toBe(1)
    expect(harness.sandbox!.corGranted).toBe(1)
    expect(harness.sandbox!.corMax).toBe(V3_SANDBOX_COR_MAX)
    expect(harness.sandbox!.records).toHaveLength(1)
    // 沙盒不新增付费轮：turns = 生产轮 + 追加轮
    expect(harness.turns).toBe(4)

    // ②b Single 层同样是 Tool 臂：自己的 harness 旁档也要有受理计数（不是只有 General 跑了）
    const singleStages = readdirSync(join(runDir, "author", "stages")).filter((name) => name.startsWith("single-"))
    expect(singleStages.length).toBeGreaterThan(0)
    for (const stage of singleStages) {
      const singleHarness = JSON.parse(
        readFileSync(join(runDir, "author", "stages", stage, "draft.json.harness.json"), "utf-8"),
      ) as { turns: number; sandbox?: { callsAccepted: number; corGranted: number; corMax: number } }
      expect(singleHarness.sandbox, `${stage} 的 harness 必须有 sandbox 段`).toBeDefined()
      expect(singleHarness.sandbox!.callsAccepted).toBe(1)
      expect(singleHarness.sandbox!.corGranted).toBe(1)
      expect(singleHarness.sandbox!.corMax).toBe(V3_SANDBOX_COR_MAX)
      expect(singleHarness.turns).toBe(4)
    }

    // ③ 真账本**实付**：派发次数与端点记录一致且 > 0，token 真的结算了
    const ledger = JSON.parse(readFileSync(join(budgetDir, "ledger.json"), "utf-8")) as {
      totals: { callsSettled: number; tokensSettled: number }
    }
    process.stdout.write(`\n[wp4-prod] ledger=${JSON.stringify(ledger.totals)} modelCalls=${server.requests.length} turns=${harness.turns} sandbox=${JSON.stringify({ accepted: harness.sandbox!.callsAccepted, granted: harness.sandbox!.corGranted })}\n`)
    expect(ledger.totals.callsSettled).toBeGreaterThan(0)
    expect(ledger.totals.callsSettled).toBe(server.requests.length)
    expect(ledger.totals.tokensSettled).toBeGreaterThan(0)

    // ④ 修正成立：final 的骰闸 = 真实回注的函数，且 ≠ draft 的原值 3
    const plan = JSON.parse(readFileSync(join(runDir, "author", "plans", "general.r0.json"), "utf-8")) as {
      rules: { when: { value: number }[] }[]
    }
    const sandboxSeen = server.requests.filter((request) => request.lastUser.includes("## 沙盒结果") || request.messages.some((message) => message.content.includes("Sandbox dry_run_opening")))
    expect(sandboxSeen.length).toBeGreaterThan(0)
    const expectedGate = diceGateFromFeedback(sandboxSeen[sandboxSeen.length - 1]!.lastUser)
    expect(plan.rules[0]!.when[0]!.value).toBe(expectedGate)
    expect(plan.rules[0]!.when[0]!.value).not.toBe(3)

    rmSync(root, { recursive: true, force: true })
  }, 600_000)

  it("Tool 首次 final 先被引导干跑，受理后 final 通过；Mental 不受该步骤约束", async () => {
    const root = mkdtempSync(join(tmpdir(), "wp4-tool-required-"))
    const budgetDir = join(root, "budget")
    const runDir = join(root, "run")
    await BudgetLedger.init({ dir: budgetDir, maxCalls: 64, maxGames: 256, maxTokens: 4_000_000 })
    const command = sandboxCommandOf({ facts, steps: line.slice(0, 2) })
    const isSingleStage = (user: string): boolean => user.includes("# Opponent deck (known,")
    const server = await startScriptedChatServer({
      sessionKeyOf: ({ firstUser }) => (isSingleStage(firstUser) ? "author-single" : "author-general"),
      reply: ({ turnIndex, messages }) => {
        const firstUser = messages.find((message) => message.role === "user")?.content ?? ""
        const inheritOpening = isSingleStage(firstUser)
        if (turnIndex === 0) return routeCompareV3Payload()
        if (turnIndex === 1) return JSON.stringify({ action: "final", plan: buildSandboxDraft({ facts, inheritOpening }) })
        if (turnIndex === 2) return JSON.stringify(command)
        return JSON.stringify({ action: "final", plan: buildSandboxDraft({ facts, inheritOpening }) })
      },
    })
    servers.push(server)
    const artifact = await createV3Actors({
      config: toolArmConfig() as never,
      workspaceRoot: root,
      budgetDir,
      runDir,
      env: { ...process.env, GI_TCG_AUTHOR_ASSETS: "repository", OPENAI_BASE_URL: server.url, OPENAI_API_KEY: "offline-test-placeholder-key", OPENAI_MODEL: V3_SANDBOX_MODEL, GI_V3_BUDGET_DIR: budgetDir },
      timeouts: { authorMs: 240_000, rewriteMs: 240_000, reflectMs: 240_000 },
    }).author()
    expect(artifact.portfolio).toContain("portfolio.r0.json")
    const harness = JSON.parse(readFileSync(join(runDir, "author", "stages", "general", "draft.json.harness.json"), "utf-8")) as { turns: number; sandbox?: { callsAccepted: number; corGranted: number } }
    expect(harness.turns).toBe(4)
    expect(harness.sandbox).toMatchObject({ callsAccepted: 1, corGranted: 1 })
    const transcript = readFileSync(join(runDir, "author", "stages", "general", "draft.json.transcript.jsonl"), "utf-8")
    expect(transcript).toContain("Before final, complete one accepted sandbox dry run")
    expect(transcript).toContain('"tool\\":\\"dry_run_opening')
    rmSync(root, { recursive: true, force: true })
  }, 600_000)

  it("Mental 未调用沙盒也可直接 final，提示词和 harness 均无 sandbox 段", async () => {
    const root = mkdtempSync(join(tmpdir(), "wp4-mental-optional-"))
    const budgetDir = join(root, "budget")
    const runDir = join(root, "run")
    await BudgetLedger.init({ dir: budgetDir, maxCalls: 64, maxGames: 256, maxTokens: 4_000_000 })
    const isSingleStage = (user: string): boolean => user.includes("# Opponent deck (known,")
    const server = await startScriptedChatServer({
      sessionKeyOf: ({ firstUser }) => (isSingleStage(firstUser) ? "author-single" : "author-general"),
      reply: ({ turnIndex, messages }) => {
        const firstUser = messages.find((message) => message.role === "user")?.content ?? ""
        const inheritOpening = isSingleStage(firstUser)
        if (turnIndex === 0) return routeCompareV3Payload()
        return JSON.stringify({ action: "final", plan: buildSandboxDraft({ facts, inheritOpening }) })
      },
    })
    servers.push(server)
    const artifact = await createV3Actors({
      config: { ...toolArmConfig(), arm: "v3-mental" } as never,
      workspaceRoot: root,
      budgetDir,
      runDir,
      env: { ...process.env, GI_TCG_AUTHOR_ASSETS: "repository", OPENAI_BASE_URL: server.url, OPENAI_API_KEY: "offline-test-placeholder-key", OPENAI_MODEL: V3_SANDBOX_MODEL, GI_V3_BUDGET_DIR: budgetDir },
      timeouts: { authorMs: 240_000, rewriteMs: 240_000, reflectMs: 240_000 },
    }).author()
    expect(artifact.portfolio).toContain("portfolio.r0.json")
    const harness = JSON.parse(readFileSync(join(runDir, "author", "stages", "general", "draft.json.harness.json"), "utf-8")) as { turns: number; sandbox?: unknown }
    expect(harness.turns).toBe(2)
    expect(harness.sandbox).toBeUndefined()
    rmSync(root, { recursive: true, force: true })
  }, 600_000)
})

// ── ⑦ 三个生产入口都认 --v3-sandbox，且都强制 V3 门控 ────────────────────────

/**
 * `--v3-sandbox` 只在 `--evolution-v3` 下成立：缺 V3 ⇒ **启动即失败**。
 *
 * 这条不是"参数校验好看"，而是四臂对照的归因保证：静默降级会让这个进程变成
 * "看起来是 Tool 臂、其实是 Mental 臂"，而产物里看不出来。三个入口（author /
 * reflect / rewrite）各自独立解析旗标，所以必须逐个真起子进程验。
 */
describe("⑦ 三个入口的 --v3-sandbox 门控（真子进程）", () => {
  const packageRoot = join(import.meta.dirname, "..", "..", "..", "..")
  const gnxPath = join(packageRoot, "..", "config", "bin", "gnx.mjs")

  /** 起一个真 CLI 子进程，返回退出码与合并输出（只验旗标门控，不调模型） */
  function runCli(cli: "run-plan-author" | "run-plan-reflect" | "run-plan-rewrite", args: readonly string[]): { code: number | null; output: string } {
    const result = spawnSync(process.execPath, [gnxPath, join(packageRoot, "src", "runtime", "plan-oneshot", "cli", `${cli}.ts`), "--", ...args], {
      encoding: "utf-8",
      timeout: 60_000,
      env: {
        ...process.env,
        // 刻意不给 OPENAI_*：门控在参数解析阶段就该拒，不该走到模型调用
        OPENAI_BASE_URL: "http://127.0.0.1:9",
        OPENAI_API_KEY: "offline-test-placeholder-key",
        OPENAI_MODEL: V3_SANDBOX_MODEL,
      },
    })
    return { code: result.status, output: `${result.stdout ?? ""}\n${result.stderr ?? ""}` }
  }

  it.each([
    ["run-plan-author", ["--deck", V3_SANDBOX_DECK, "--out", "/tmp/x.json", "--v3-sandbox"]],
    ["run-plan-reflect", ["--run-dir", "/tmp/none", "--out", "/tmp/x.json", "--v3-sandbox"]],
    ["run-plan-rewrite", ["--portfolio", "/tmp/none.json", "--run-dir", "/tmp/none", "--out", "/tmp/x", "--v3-sandbox"]],
  ] as const)("%s：缺 --evolution-v3 ⇒ 退出码非 0 且点名 requires --evolution-v3", (cli, args) => {
    const { code, output } = runCli(cli, args)
    expect(code).not.toBe(0)
    expect(output).toMatch(/requires --evolution-v3/)
    // 不是"不认识这个旗标"（那说明旗标根本没接上）
    expect(output).not.toMatch(/unknown flag: --v3-sandbox/)
    // 每次都是冷启动 tsx 子进程（并行时首编译可达数秒），给足墙钟
  }, 60_000)

  it("author：给了 --evolution-v3 但 --turns=1 ⇒ 拒（修错回合不存在，沙盒无处可花）", () => {
    const { code, output } = runCli("run-plan-author", [
      "--deck", V3_SANDBOX_DECK, "--out", "/tmp/x.json",
      "--evolution-v3", "--v3-sandbox", "--turns", "1",
    ])
    expect(code).not.toBe(0)
    // 两条纪律都在生产侧：`--evolution-v3` 要求 --turns >= 3（route_compare），
    // `--v3-sandbox` 要求 --turns > 1（要有修错回合）。--turns=1 会先撞前者，
    // 所以两者都接受——关键是**拒**，而不是静默当成 Mental 臂跑。
    expect(output).toMatch(/--turns >= 3|--turns > 1|harness loop/)
  }, 60_000)
})
