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
 * L1-FIX1（2026-10-10）：**budget 归因**增量读数（`thenMissBudget` /
 * `perRuleThenMissBudget`）的验收测试。背景 = `output/l1-integration-battles-20261010/
 * OBSERVATIONS.md` §1.4/§3：既有 thenMiss 三分的候选面是**已被预算硬闸滤过的池** ⇒ 预算饥饿
 * 被洗成良性的 availability（budget 臂 `global:33` 155 次 thenMiss 全 avail / constraint=0，
 * base 仅 26 次），反思会把"规则完全没问题、只是被顶层 `budget` 掐死"读成"规则健康"。
 *
 * 本批**不改**三分的计算口径（仍在过滤后的池上算 —— 跨代可比性硬约束），只新增一条**正交
 * 叠加归因**读数：`when` 为真、且在**未过滤**的候选面上有匹配候选、而过滤后零命中 ⇒ 该 miss
 * 的成因是预算闸（判据与纪律见 trace.ts 的 PlanTraceEntry.thenMissBudget）。
 *
 * 用例覆盖（与任务验收一一对应）：
 * 1. 闸滤掉候选 ⇒ 新桶计数正确（per-决策点 + run 级 `perRuleThenMissBudget`）；
 * 2. **旧三分逐字节不变**：同一决策点在"闸过滤"与"手工预过滤（= 旧代码看到的池）"两种形态下，
 *    三分子集完全一致；把新键与 `budget` 读数键剥掉后条目**逐字节相同**；
 * 3. 同一决策点上"真·availability 落空"与"budget 造成的落空"被分开（前者不进新桶）；
 * 4. 无 `budget` 段 / 配额命中但未打满 ⇒ **键省略**（trace 条目与 summary 都不落键）；
 * 5. 换算纯函数 `splitThenMiss` 的第 4 参**只被带出**，不进任何减除式；
 * 6. chain-stats 的 `thenMissBudgetAttributionOf` + report.md 增量行（既有行不变）。
 *
 * 真实引擎对局：状态经 `reachActionPoint` 从真实开局推进到 action 决策点（与
 * `plan-budget.test.ts` 同一手法、同一受控 slate 口径）。
 */

import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { CURRENT_VERSION, Game, exposeState, type DeckConfig, type GameState } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { ActionValidity, DiceType, createRpcRequest } from "@gi-tcg/typings"
import { PlanPlayerIO } from "./plan-player-io.js"
import { createSeededInitialState } from "../../sandbox/seeded-game.js"
import { splitThenMiss } from "./cli/thenmiss-split.js"
import {
  buildChainStatsReport,
  renderChainStatsMarkdown,
  thenMissBudgetAttributionOf,
  type ChainTraceEntry,
} from "./chain-stats.js"
import type { DecisionRuleV1, GamePlanV1 } from "./game-plan-v1.js"
import type { RpcAction } from "./action-match.js"
import type { PbViewState } from "./fields.js"
import type { PlanTraceEntry, PlanTraceFile } from "./trace.js"

const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

const data = getData(CURRENT_VERSION)
const deck0 = DEFAULT_ASSETS_MANAGER.decode(DECK0) as DeckConfig
const deck1 = DEFAULT_ASSETS_MANAGER.decode(DECK1) as DeckConfig

function makePlan(rules: DecisionRuleV1[], budget?: GamePlanV1["budget"]): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "thenmissbudget0101",
    parentPlanId: null,
    createdAt: "2026-10-10T00:00:00.000Z",
    author: "manual",
    context: { deckCode: DECK0, opponent: { kind: "mirror" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules,
    fallback: { policy: "conservative" },
    ...(budget !== undefined ? { budget } : {}),
  }
}

function stubResp(method: string, value: Record<string, unknown>) {
  return { response: { $case: method as never, value: value as never } }
}

/** 真实开局推进到首个 action 决策点（与 plan-budget.test.ts 同口径：raw seed 经域派生） */
async function reachActionPoint(seed: number): Promise<{ state: GameState; actions: RpcAction[] } | null> {
  const { initialState } = createSeededInitialState({
    data,
    decks: [deck0, deck1] as [DeckConfig, DeckConfig],
    rawSeed: seed,
  })
  const game = new Game(initialState)
  let captured: { state: GameState; actions: RpcAction[] } | null = null
  const io = {
    notify: () => {},
    rpc: (request: { request?: { $case?: string; value?: unknown } }) => {
      const m = request.request?.$case
      if (m === "action" && captured === null) {
        const value = request.request?.value as { action?: unknown[] }
        if ((value.action?.length ?? 0) > 0) {
          captured = { state: game.state, actions: value.action as RpcAction[] }
          return new Promise(() => {}) // 永不返回：对局悬挂待 GC
        }
      }
      if (m === "chooseActive") {
        const c = (request.request?.value as { candidateIds?: number[] })?.candidateIds ?? []
        return Promise.resolve(stubResp("chooseActive", { activeCharacterId: c[0] ?? 0 }))
      }
      if (m === "rerollDice") return Promise.resolve(stubResp("rerollDice", { diceToReroll: [] }))
      if (m === "switchHands") return Promise.resolve(stubResp("switchHands", { removedHandIds: [] }))
      if (m === "selectCard") {
        const c = (request.request?.value as { candidateDefinitionIds?: number[] })?.candidateDefinitionIds ?? []
        return Promise.resolve(stubResp("selectCard", { selectedDefinitionId: c[0] ?? 0 }))
      }
      return Promise.resolve(stubResp("action", { chosenActionIndex: 0, usedDice: [] }))
    },
  }
  game.players[0].io = io as never
  game.players[1].io = io as never
  void game.start().catch(() => null)
  for (let i = 0; i < 200_000 && captured === null; i++) await new Promise((r) => setImmediate(r))
  try {
    game.terminate()
  } catch {
    // 悬挂中的对局被 terminate：预期
  }
  return captured
}

/**
 * 受控 slate（与 plan-budget.test.ts 同口径）：`useSkill`（骰耗 = skillDice）· `elementalTuning`
 * （骰耗 1，净 0）· 一张零费 `playCard` · `declareEnd`（0）。`autoSelectedDice` 就是回给引擎、
 * 被引擎逐枚扣减的那一份 ⇒ 直接改写它 = 精确控制"这一拍净花了几枚骰子"。
 */
function controlledSlate(actions: readonly RpcAction[], skillDice: number): {
  slate: RpcAction[]
  useSkill: number
  tuning: number
  freeCard: number
  declareEnd: number
} {
  const pick = (c: string) => actions.find((a) => a.action?.$case === c)
  const useSkill = pick("useSkill")
  const tuning = pick("elementalTuning")
  const declareEnd = pick("declareEnd")
  const card = pick("playCard")
  if (!useSkill || !tuning || !declareEnd || !card) {
    throw new Error("受控 slate 需要真实 slate 里存在 useSkill / elementalTuning / playCard / declareEnd 候选")
  }
  const dice = (n: number) => Array.from({ length: n }, () => DiceType.Omni)
  return {
    slate: [
      { ...useSkill, validity: ActionValidity.VALID, autoSelectedDice: dice(skillDice) },
      { ...tuning, validity: ActionValidity.VALID, autoSelectedDice: dice(1) },
      { ...card, validity: ActionValidity.VALID, autoSelectedDice: dice(0) },
      { ...declareEnd, validity: ActionValidity.VALID, autoSelectedDice: dice(0) },
    ],
    useSkill: 0,
    tuning: 1,
    freeCard: 2,
    declareEnd: 3,
  }
}

/** 在同一 PlanPlayerIO 实例上连续驱动若干次 action 决策（与 plan-budget.test.ts 同实现） */
async function runSteps(
  base: { state: GameState; actions: RpcAction[] },
  steps: Array<{ view?: PbViewState; actions: readonly RpcAction[] }>,
  plan: GamePlanV1,
): Promise<{ chosen: number[]; entries: PlanTraceEntry[]; trace: PlanTraceFile }> {
  const side = base.state.currentTurn
  const io = new PlanPlayerIO({
    side,
    plan,
    gameData: data,
    trace: { planId: "thenmissbudget0101", parentPlanId: null, side, opponentPolicy: "baseline", seed: 1 },
  })
  const chosen: number[] = []
  for (const step of steps) {
    const view = step.view ?? (exposeState(side, base.state) as PbViewState)
    io.notify({ state: view } as never)
    const resp = await io.rpc(createRpcRequest("action", { action: step.actions as never[] }))
    if (resp.response?.$case !== "action") throw new Error("unexpected response")
    chosen.push(resp.response.value.chosenActionIndex)
  }
  const traceFile = io.getTraceFile()
  return { chosen, entries: traceFile.entries, trace: traceFile }
}

/** 判据恒真（每回合都受配额管）的配额段 */
function alwaysBudget(diceMax: number): GamePlanV1["budget"] {
  return { perTurn: [{ when: [{ field: "round", op: ">=", value: 1 }], diceMax }] }
}

const skillRule: DecisionRuleV1[] = [{ priority: 1, then: { action_case: "useSkill" }, reason: "出手" }]

/** 条目的三分读数 + 新键（对比用；`budget`/`thenMissBudget` 是 L1-9 / L1-FIX1 增量键） */
function missView(e: PlanTraceEntry): {
  thenMiss: string[]
  availability: string[]
  previewFiltered: string[]
  budget: string[]
} {
  return {
    thenMiss: e.thenMiss ?? [],
    availability: e.thenMissAvailability ?? [],
    previewFiltered: e.thenMissPreviewFiltered ?? [],
    budget: e.thenMissBudget ?? [],
  }
}

/** 剥掉两个增量读数键（`budget` = L1-9 闸读数；`thenMissBudget` = 本批新增） */
function withoutIncrementalKeys(e: PlanTraceEntry): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...e }
  delete copy.budget
  delete copy.thenMissBudget
  return copy
}

// ── 1) 闸滤掉候选 ⇒ 新桶计数正确（per 决策点 + run 级）────────────────────

describe("L1-FIX1：预算闸造成的 thenMiss 单列归因", () => {
  it("打满后 then=useSkill 零命中 ⇒ thenMissBudget 记该规则；summary 并列聚合", async () => {
    const point = (await reachActionPoint(7))!
    const { slate, useSkill, declareEnd } = controlledSlate(point.actions, 2)
    const { chosen, entries, trace } = await runSteps(point, [
      { actions: slate },
      { actions: slate },
    ], makePlan(skillRule, alwaysBudget(2)))

    expect(chosen).toEqual([useSkill, declareEnd])
    // 第一拍：闸命中但未打满（spent 0 < 2）⇒ 正常出手
    expect(entries[0].budget).toEqual({ spent: 0, max: 2, entry: 0, hit: false })
    expect(entries[0]).not.toHaveProperty("thenMissBudget")
    // 第二拍：spent 2 ≥ 2 ⇒ 唯一耗骰候选（useSkill，净 2）被滤 ⇒ 规则零命中
    expect(entries[1].budget).toEqual({ spent: 2, max: 2, entry: 0, hit: true, filtered: 1 })
    expect(entries[1].fallbackUsed).toBe(true)
    expect(missView(entries[1])).toEqual({
      thenMiss: ["global:1"],
      availability: ["global:1"], // 三分照旧：过滤后的池里没有 useSkill 候选 ⇒ availability
      previewFiltered: [],
      budget: ["global:1"],       // 新桶：这条落空的成因就是预算闸
    })
    // run 级并列聚合（**非空才落键**）
    expect(trace.summary.perRuleThenMissBudget).toEqual({ "global:1": 1 })
  }, 90000)

  it("**旧三分逐字节不变**：闸过滤 vs 手工预过滤（旧代码看到的池）同读数", async () => {
    const point = (await reachActionPoint(7))!
    const { slate, tuning, freeCard, declareEnd } = controlledSlate(point.actions, 2)
    // A：声明配额（第二拍闸把 useSkill 滤掉）
    const a = await runSteps(point, [{ actions: slate }, { actions: slate }], makePlan(skillRule, alwaysBudget(2)))
    // B：不声明配额，但第二拍的 slate **手工去掉** useSkill = 旧代码在 A 的第二拍看到的候选面
    const b = await runSteps(point, [
      { actions: slate },
      { actions: [slate[tuning], slate[freeCard], slate[declareEnd]] },
    ], makePlan(skillRule))

    // ① 三分读数完全一致（新桶不改变既有口径）
    expect(missView(a.entries[1]).thenMiss).toEqual(missView(b.entries[1]).thenMiss)
    expect(missView(a.entries[1]).availability).toEqual(missView(b.entries[1]).availability)
    expect(missView(a.entries[1]).previewFiltered).toEqual(missView(b.entries[1]).previewFiltered)
    expect(a.entries[1].candidateCount).toBe(b.entries[1].candidateCount)
    // ② 新桶只在真有闸的一侧出现：A 有、B 的 trace 完全不含该键
    expect(missView(a.entries[1]).budget).toEqual(["global:1"])
    expect(missView(b.entries[1]).budget).toEqual([])
    expect(JSON.stringify(b.entries)).not.toContain("thenMissBudget")
    expect(b.trace.summary.perRuleThenMissBudget).toBeUndefined()
    // ③ 剥掉两个增量读数键后，A 的第二拍条目与 B 的第二拍条目**逐字节相同**
    //    （= 本批对既有读数零扰动；`budget` 是 L1-9 的既有增量键，本批不碰）
    expect(JSON.stringify(withoutIncrementalKeys(a.entries[1])))
      .toBe(JSON.stringify(withoutIncrementalKeys(b.entries[1])))
  }, 120000)

  it("同一决策点上真·availability 落空（无此卡）**不进**新桶，只有被滤的那条进", async () => {
    const point = (await reachActionPoint(7))!
    const { slate, useSkill, declareEnd } = controlledSlate(point.actions, 2)
    const rules: DecisionRuleV1[] = [
      // global:1 ＝ 钉死一张本局不在手上的卡 ⇒ 真·availability（与预算无关）
      { priority: 1, then: { action_case: "playCard", card_def_id: 999999 }, reason: "不存在的卡" },
      { priority: 2, then: { action_case: "useSkill" }, reason: "出手（会被闸滤）" },
      { priority: 3, then: { action_case: "declareEnd" }, reason: "收尾" },
    ]
    const { chosen, entries, trace } = await runSteps(point, [
      { actions: slate },
      { actions: slate },
    ], makePlan(rules, alwaysBudget(2)))

    expect(chosen[0]).toBe(useSkill) // 第一拍：p2 命中（闸未打满）
    expect(chosen[1]).toBe(declareEnd) // 第二拍：p3 命中（p1/p2 都落空）
    expect(missView(entries[1])).toEqual({
      thenMiss: ["global:1", "global:2"],
      availability: ["global:1", "global:2"],
      previewFiltered: [],
      budget: ["global:2"], // 只有 useSkill 那条是预算造成的
    })
    expect(entries[1].matchedRule?.priority).toBe(3)
    expect(entries[1].fallbackUsed).toBe(false)
    expect(trace.summary.perRuleThenMissBudget).toEqual({ "global:2": 1 })
  }, 90000)

  // ── 2) 键省略：无闸 / 未打满 ⇒ trace 与 summary 都不落键 ──

  it("无 `budget` 段 / 配额命中但未打满 ⇒ `thenMissBudget` 键省略（条目与 summary 都无）", async () => {
    const point = (await reachActionPoint(7))!
    const { slate } = controlledSlate(point.actions, 2)
    const noBudget = await runSteps(point, [{ actions: slate }, { actions: slate }], makePlan(skillRule))
    const notHit = await runSteps(point, [{ actions: slate }, { actions: slate }], makePlan(skillRule, alwaysBudget(5)))
    for (const r of [noBudget, notHit]) {
      for (const e of r.entries) expect(e).not.toHaveProperty("thenMissBudget")
      expect(r.trace.summary.perRuleThenMissBudget).toBeUndefined()
      expect(JSON.stringify(r.trace.entries)).not.toContain("thenMissBudget")
    }
    // 未打满的臂里 `budget.filtered` 恒缺省（没有候选被滤）
    for (const e of notHit.entries) expect(e.budget?.filtered ?? 0).toBe(0)
  }, 90000)
})

// ── 3) 换算纯函数：第 4 参只被带出，不进减除式 ───────────────────────────

describe("L1-FIX1：splitThenMiss 的第 4 参（budget 归因）是叠加读数", () => {
  it("三分各读数与 3 参调用逐字面相同；budgetTotal / budgetByRule 单独带出", () => {
    const miss = { "global:2": 10, "global:3": 4 }
    const avail = { "global:2": 9, "global:3": 4 }
    const preview = { "global:2": 1 }
    const budget = { "global:2": 7, "global:9": 3 } // global:9 只在 budget 映射里
    const three = splitThenMiss(miss, avail, preview)
    const four = splitThenMiss(miss, avail, preview, budget)
    expect(four.total).toBe(three.total)
    expect(four.availabilityTotal).toBe(three.availabilityTotal)
    expect(four.previewFilteredTotal).toBe(three.previewFilteredTotal)
    expect(four.constraintTotal).toBe(three.constraintTotal)
    expect(four.constraintByRule).toEqual(three.constraintByRule)
    expect(four.availabilityByRule).toEqual(three.availabilityByRule)
    expect(four.previewFilteredByRule).toEqual(three.previewFilteredByRule)
    // 叠加读数本身
    expect(four.budgetTotal).toBe(10)
    expect(four.budgetByRule).toEqual({ "global:2": 7, "global:9": 3 })
    // 旧产物 / 未透传 ⇒ 0 / {}（不落行）
    expect(three.budgetTotal).toBe(0)
    expect(three.budgetByRule).toEqual({})
  })
})

// ── 5) reflect 侧接线测试（源码级；`run-plan-reflect.ts` 顶层 await main() ⇒ 不可 import）──

describe("L1-FIX1：reflect 的 battle-stats 接线测试（源码级）", () => {
  const SRC = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "cli", "run-plan-reflect.ts"), "utf-8")

  it("budget 归因读数确实被取出、喂进 splitThenMiss、并按非空条件落独立行", () => {
    // 取数（逐组；summary 优先 + 逐局 trace 回落腿）
    expect(SRC).toContain("async function thenMissBudgetByRuleOf(")
    expect(SRC).toContain("perRuleThenMissBudget")
    expect(SRC).toContain("await listGameDirs(dir)")
    // 装配点：喂进换算（第 4 参）+ 条件行
    expect(SRC).toContain("thenMissBudgetByGroup[i],")
    expect(SRC).toContain("const thenMissBudgetByGroup = await Promise.all(")
    const splitAt = SRC.indexOf("thenMissBudgetByGroup[i],")
    const lineAt = SRC.indexOf("if (split.budgetTotal > 0) {")
    const pushAt = SRC.indexOf("budget-filtered then-miss (orthogonal attribution")
    expect(lineAt).toBeGreaterThan(splitAt)
    expect(pushAt).toBeGreaterThan(lineAt)
    // 既有三行仍在、且行文本未变（本批只加行，不改行）
    expect(SRC).toContain("`- availability-miss (benign, NOT a dead-rule signal:")
    expect(SRC).toContain("`- preview-filtered-miss (benign/expected, NOT a dead-rule signal either:")
    expect(SRC).toContain("`- constraint-miss (the real dead-rule signal:")
  })
})


// ── 4) chain-stats：归因汇总 + report.md 增量行（既有行不变）──────────────

function chainFixturePlan(): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "thenmissbudget-chain",
    parentPlanId: null,
    createdAt: "2026-10-10T00:00:00.000Z",
    author: "test",
    context: { deckCode: "fixture-deck", opponent: { kind: "unknown_deck" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 5, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules: [{ priority: 10, then: { action_case: "declareEnd" }, reason: "收尾" }],
    fallback: { policy: "declare_end" },
  }
}

function chainEntries(budgetKeys: readonly string[]): ChainTraceEntry[] {
  return [
    { matchedRuleKey: "global:10", thenMiss: [], thenMissAvailability: [], thenMissPreviewFiltered: [], flagsSet: [] },
    {
      matchedRuleKey: null,
      thenMiss: ["global:33", "global:33", "global:16"],
      thenMissAvailability: ["global:33", "global:33", "global:16"],
      thenMissPreviewFiltered: [],
      ...(budgetKeys.length > 0 ? { thenMissBudget: budgetKeys } : {}),
      flagsSet: [],
    },
  ]
}

describe("L1-FIX1：chain-stats 的 budget 归因读数", () => {
  it("thenMissBudgetAttributionOf：summary 优先；缺映射回落逐局 trace；空 ⇒ null", () => {
    const traces = [chainEntries(["global:33", "global:33", "global:16"])]
    const fromTrace = thenMissBudgetAttributionOf(traces, null)
    expect(fromTrace).toEqual({
      total: 3,
      byRule: { "global:16": 1, "global:33": 2 },
      source: "trace",
    })
    // summary 有该映射 ⇒ 以它为准（未来批跑的聚合路径）
    const fromSummary = thenMissBudgetAttributionOf(traces, { perRuleThenMissBudget: { "global:33": 5 } })
    expect(fromSummary).toEqual({ total: 5, byRule: { "global:33": 5 }, source: "summary" })
    // 无 budget 读数 ⇒ null（报告不落键、markdown 不落行）
    expect(thenMissBudgetAttributionOf([chainEntries([])], null)).toBeNull()
    expect(thenMissBudgetAttributionOf([chainEntries([])], {})).toBeNull()
  })

  it("report 落增量键 + report.md 增量行；无读数 ⇒ 键与行都不出现（旧形状不变）", () => {
    const from = (traces: ChainTraceEntry[]) => buildChainStatsReport({
      runDir: "fixture-run",
      side: 0,
      plan: chainFixturePlan(),
      traces: [traces],
      summary: null,
      generatedAt: "2026-10-10T00:00:00.000Z",
    })
    const withBudget = from(chainEntries(["global:33", "global:33", "global:16"]))
    expect(withBudget.thenMissBudget).toEqual({
      total: 3,
      byRule: { "global:33": 2, "global:16": 1 },
      source: "trace",
    })
    const md = renderChainStatsMarkdown(withBudget)
    expect(md).toContain("- 预算闸归因（'thenMissBudget'，增量叠加读数，来源=trace）：3 次 / 2 条规则")
    expect(md).toContain('"global:33":2')
    // 既有口径行逐字面仍在（本批只增行）
    expect(md).toContain("- 计数来源：perRule hits=")
    expect(md).toContain("- 交叉核对：summary.json")
    // 无读数 ⇒ 整键缺省 + report.md 无该行
    const withoutBudget = from(chainEntries([]))
    expect(withoutBudget).not.toHaveProperty("thenMissBudget")
    expect(renderChainStatsMarkdown(withoutBudget)).not.toContain("预算闸归因")
  })

  it("三分换算不受新键影响（chain-stats 侧同一条纪律）", () => {
    const withBudget = buildChainStatsReport({
      runDir: "fixture-run",
      side: 0,
      plan: chainFixturePlan(),
      traces: [chainEntries(["global:33"])],
      summary: null,
      generatedAt: "2026-10-10T00:00:00.000Z",
    })
    const without = buildChainStatsReport({
      runDir: "fixture-run",
      side: 0,
      plan: chainFixturePlan(),
      traces: [chainEntries([])],
      summary: null,
      generatedAt: "2026-10-10T00:00:00.000Z",
    })
    // 报告主体（除新键与 generatedAt 外）逐字节相同
    const strip = (r: Record<string, unknown>): Record<string, unknown> => {
      const copy = { ...r }
      delete copy.thenMissBudget
      delete copy.generatedAt
      return copy
    }
    expect(JSON.stringify(strip(withBudget as unknown as Record<string, unknown>)))
      .toBe(JSON.stringify(strip(without as unknown as Record<string, unknown>)))
  })
})
