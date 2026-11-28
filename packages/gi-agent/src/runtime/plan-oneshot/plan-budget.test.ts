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
 * L1-9「跨角色 / 跨回合的全局资源预算（带价分配）」的验收测试
 * （`output/attribution-testdata/_audit-infra/L1-CHECKLISTS.md` L1-9）：
 *
 * - **schema / validate**：`budget.perTurn[]` 的形态、闭键、`diceMax` 正整数域、`when`
 *   非空且复用规则链的**同一条校验链**；`--sequence-fields off` 把
 *   `self.diceSpentThisTurn` 按未知字段整批拒收（经 SEQUENCE 词表自动获得）；
 * - **计数口径**：`self.diceSpentThisTurn` = 本回合**骰池净支出**（非调和动作的
 *   `usedDice.length`；**调和记 0**——引擎扣 1 枚再补 1 枚）；**turn 键变化清零**
 *   （回合作用域），且与 F6 整局计数（`self.tuningsThisGame`）**互不清零**；
 * - **硬闸**：命中配额的 `when` 且已花骰数 >= `diceMax` ⇒ 净支出 > 0 的候选被**滤除**
 *   （`declareEnd` / 调和 / 零费候选仍可选）；**未声明 `budget` 段 ⇒ 逐字节不变**
 *   （trace 无 `budget` 键、选择与不声明时完全一致）；
 * - **端到端**：宣言 `budget` 的合成对局批跑 ⇒ 逐条扫 trace，**配额违规次数 = 0**
 *   （`budget.hit === true` 的条目里选中的动作不是耗骰动作）。
 *
 * 真实引擎对局：状态经 `reachActionPoint` 从真实开局推进到 action 决策点（与
 * `plan-player-io-spend.test.ts` 同一手法），候选取自引擎真实 slate；受控用例在此基础
 * 上改写 `autoSelectedDice`（= 引擎实际扣减面）以精确控制"这一拍净花了几枚骰子"。
 */

import { describe, expect, it } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CURRENT_VERSION, Game, exposeState, type DeckConfig, type GameState } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { ActionValidity, DiceType, createRpcRequest } from "@gi-tcg/typings"
import { PlanPlayerIO } from "./plan-player-io.js"
import { createSeededInitialState } from "../../sandbox/seeded-game.js"
import { runPlanBatch } from "./batch-runner.js"
import { normalizePlanNumericFields, validateGamePlan } from "./validate.js"
import { evaluateWhenAll, isKnownPlanField, resolvePlanField, type PbViewState } from "./fields.js"
import type { DecisionRuleV1, GamePlanV1 } from "./game-plan-v1.js"
import type { RpcAction } from "./action-match.js"
import type { PlanTraceEntry, PlanTraceFile } from "./trace.js"

const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

const data = getData(CURRENT_VERSION)
const deck0 = DEFAULT_ASSETS_MANAGER.decode(DECK0) as DeckConfig
const deck1 = DEFAULT_ASSETS_MANAGER.decode(DECK1) as DeckConfig

function makePlan(rules: DecisionRuleV1[], opts: {
  budget?: GamePlanV1["budget"]
  policy?: "conservative" | "baseline"
} = {}): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "budgetl1901",
    parentPlanId: null,
    createdAt: "2026-10-09T00:00:00.000Z",
    author: "manual",
    context: { deckCode: DECK0, opponent: { kind: "mirror" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules,
    fallback: { policy: opts.policy ?? "conservative" },
    ...(opts.budget !== undefined ? { budget: opts.budget } : {}),
  }
}

function stubResp(method: string, value: Record<string, unknown>) {
  return { response: { $case: method as never, value: value as never } }
}

/**
 * 真实开局推进到**首个 action 决策点**。随机性口径与生产批跑一致：raw seed 经
 * `deriveGameSeeds` 派生 dice / 两副牌 shuffle（不再用 seed+1 / seed+2）。
 */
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
 * 把真实 slate 收敛成**受控 slate**：`useSkill`（骰耗 = `skillDice`）· `elementalTuning`
 * （骰耗 1，净 0）·（一张**零费 playCard**）· `declareEnd`（0）。
 *
 * `autoSelectedDice` 就是回给引擎、被引擎逐枚扣减的那一份（`core/src/game.ts`）⇒ 直接
 * 改写它 = 精确控制"这一拍净花几枚骰子"。零费 playCard 由真实候选改写而来（模拟本身就是
 * 0 费 / 被全额减费的牌），用来钉住"净支出 0 的候选不受闸"。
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

/**
 * 在**同一个** PlanPlayerIO 实例上连续驱动若干次 action 决策（同一回合内的多次决策 /
 * 回合键变化都靠逐拍的视图拼接表达），返回逐拍的 chosen 与 trace 条目。
 */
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
    trace: { planId: "budgetl1901", parentPlanId: null, side, opponentPolicy: "baseline", seed: 1 },
  })
  const chosen: number[] = []
  for (const step of steps) {
    const view = step.view ?? (exposeState(side, base.state) as PbViewState)
    io.notify({ state: view } as never)
    const resp = await io.rpc(createRpcRequest("action", { action: step.actions as never[] }))
    if (resp.response?.$case !== "action") throw new Error("unexpected response")
    chosen.push(resp.response.value.chosenActionIndex)
  }
  const trace = io.getTraceFile()
  return { chosen, entries: trace.entries, trace }
}

/** 回合键变化（notify 的复位点 = `roundNumber:currentTurn` 键变化）：只动 roundNumber */
function nextTurnView(view: PbViewState): PbViewState {
  return { ...view, roundNumber: view.roundNumber + 1 }
}

/** trace 条目去掉 `budget` 读数键（"声明了一条不命中的配额"应与"未声明"逐字节一致） */
function withoutBudgetKey(e: PlanTraceEntry): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...e }
  delete copy.budget
  return copy
}

// ── 1) 字段：self.diceSpentThisTurn ─────────────────────────────────────

describe("L1-9：`self.diceSpentThisTurn` 字段（白名单 + 求值）", () => {
  it("在序列设施词表内；`--sequence-fields off` 整批拒收", () => {
    expect(isKnownPlanField("self.diceSpentThisTurn")).toBe(true)
    expect(isKnownPlanField("self.diceSpentThisTurn", { sequenceFields: false })).toBe(false)
  })

  it("求值 = ctx 注入值；ctx 缺省 = 0（计数域下界，`>= N` 与 `== 0` 都可判）", async () => {
    const point = (await reachActionPoint(7))!
    const view = exposeState(point.state.currentTurn, point.state) as PbViewState
    const base = {
      state: view,
      side: point.state.currentTurn,
      phaseId: null,
      actionsTakenThisTurn: 1,
      gameData: data,
    }
    expect(resolvePlanField("self.diceSpentThisTurn", base)).toBe(0)
    expect(resolvePlanField("self.diceSpentThisTurn", { ...base, diceSpentThisTurn: 3 })).toBe(3)
    const cond = [{ field: "self.diceSpentThisTurn", op: ">=" as const, value: 3 }]
    expect(evaluateWhenAll(cond, base)).toBe(false)
    expect(evaluateWhenAll(cond, { ...base, diceSpentThisTurn: 3 })).toBe(true)
    expect(evaluateWhenAll([{ field: "self.diceSpentThisTurn", op: "==" as const, value: 0 }], base)).toBe(true)
  }, 60000)
})

// ── 2) validate：budget 段判据 ──────────────────────────────────────────

describe("L1-9：validate 的 `budget` 段判据", () => {
  const basePlan = (budget: unknown): GamePlanV1 =>
    ({ ...makePlan([{ priority: 1, then: { action_case: "declareEnd" }, reason: "t" }]), budget }) as GamePlanV1
  const ctx = { deck: { characters: [1403, 1303], cards: [] as number[] }, data }
  const budgetIssues = (budget: unknown): string[] => {
    const r = validateGamePlan(basePlan(budget), ctx)
    return r.issues
      .filter((i) => i.path === "budget" || i.path.startsWith("budget."))
      .map((i) => `${i.path}: ${i.message}`)
  }

  it("合法形态（when 复用规则字段白名单 + anyOf）⇒ 零 budget issue", () => {
    expect(budgetIssues({
      perTurn: [
        { when: [{ field: "self.active.defId", op: "==", value: 1403 }], diceMax: 3 },
        { when: [{ anyOf: [{ field: "self.active.defId", op: "==", value: 1303 }, { field: "round", op: ">=", value: 4 }] }], diceMax: 2 },
      ],
    })).toEqual([])
  })

  it("形态 / 闭键 / 域逐条拒收", () => {
    expect(budgetIssues([])).toHaveLength(1)                                   // budget 非对象
    expect(budgetIssues({ perTurn: [] })).toHaveLength(1)                      // perTurn 空
    expect(budgetIssues({ perTurn: "x" })).toHaveLength(1)                     // perTurn 非数组
    expect(budgetIssues({ perTurn: [{ when: [{ field: "round", op: ">=", value: 1 }] }] }))
      .toHaveLength(1)                                                          // 缺 diceMax
    expect(budgetIssues({ perTurn: [{ when: [{ field: "round", op: ">=", value: 1 }], diceMax: 0 }] }))
      .toHaveLength(1)                                                          // diceMax = 0
    expect(budgetIssues({ perTurn: [{ when: [{ field: "round", op: ">=", value: 1 }], diceMax: 1.5 }] }))
      .toHaveLength(1)                                                          // 非整数
    expect(budgetIssues({ perTurn: [{ when: [{ field: "round", op: ">=", value: 1 }], diceMax: "3" }] }))
      .toHaveLength(1)                                                          // 字符串（normalize 未跑）
    expect(budgetIssues({ perTurn: [], extra: 1 }).some((m) => m.includes("unknown key: extra"))).toBe(true)
    expect(budgetIssues({ perTurn: [{ when: [{ field: "round", op: ">=", value: 1 }], diceMax: 1, extra: 1 }] })
      .some((m) => m.includes("unknown key: extra"))).toBe(true)
    expect(budgetIssues({ perTurn: [null] })).toHaveLength(1)                  // 条目非对象
  })

  it("`when` 必须非空数组，且逐条走规则链的同一条校验链（未知字段 / 未知 op 都拦）", () => {
    expect(budgetIssues({ perTurn: [{ when: [], diceMax: 1 }] })).toHaveLength(1)
    expect(budgetIssues({ perTurn: [{ when: [{ field: "self.nonexistent", op: "==", value: 1 }], diceMax: 1 }] })
      .some((m) => m.includes("unknown field"))).toBe(true)
    expect(budgetIssues({ perTurn: [{ when: [{ field: "round", op: "===", value: 1 }], diceMax: 1 }] })
      .some((m) => m.includes("op"))).toBe(true)
  })

  it("`--sequence-fields off`：`self.diceSpentThisTurn` 作条件字段 ⇒ 未知字段拒收", () => {
    const plan = basePlan({ perTurn: [{ when: [{ field: "self.diceSpentThisTurn", op: ">=", value: 1 }], diceMax: 2 }] })
    expect(validateGamePlan(plan, ctx, { sequenceFields: true }).issues.filter((i) => i.path.startsWith("budget."))).toEqual([])
    const off = validateGamePlan(plan, ctx, { sequenceFields: false })
    expect(off.issues.some((i) => i.path.startsWith("budget.") && i.message.includes("unknown field: self.diceSpentThisTurn"))).toBe(true)
  })

  it("normalize：`diceMax` 字符串化数字归一；`perTurn` 单对象数组化", () => {
    const out = normalizePlanNumericFields(basePlan({ perTurn: { when: [{ field: "round", op: ">=", value: "1" }], diceMax: "3" } }))
    const entry = out.budget?.perTurn?.[0]
    expect(entry?.diceMax).toBe(3)
    // `when[0]` 是 WhenConditionV1 联合（原子 | anyOf）⇒ 取 value 前先窄化
    const cond = entry?.when?.[0] as { value?: unknown } | undefined
    expect(cond?.value).toBe(1)
    expect(validateGamePlan(out, ctx).issues.filter((i) => i.path.startsWith("budget."))).toEqual([])
  })
})

// ── 3) 计数口径：净支出 / 调和记 0 / turn 清零 / 与 F6 互不清零 ──────────

describe("L1-9：diceSpentThisTurn 计数口径", () => {
  it("非调和动作累计 usedDice 枚数；同一回合内逐拍累加", async () => {
    const point = (await reachActionPoint(7))!
    const { slate, useSkill, declareEnd } = controlledSlate(point.actions, 2)
    // 探针：spent >= 2 ⇒ declareEnd；否则 useSkill
    const rules: DecisionRuleV1[] = [
      { priority: 1, when: [{ field: "self.diceSpentThisTurn", op: ">=", value: 2 }], then: { action_case: "declareEnd" }, reason: "配额用尽 ⇒ 收尾" },
      { priority: 2, then: { action_case: "useSkill" }, reason: "正常出手" },
    ]
    const { chosen, entries } = await runSteps(point, [{ actions: slate }, { actions: slate }], makePlan(rules))
    expect(chosen[0]).toBe(useSkill)     // spent 0 ⇒ 出手（花 2 枚）
    expect(chosen[1]).toBe(declareEnd)   // spent 2 ⇒ 探针命中（计数确实累计到 2）
    for (const e of entries) expect(e).not.toHaveProperty("budget") // 未声明 budget ⇒ 无读数键
  }, 90000)

  it("调和 +0（净支出）：连调两次后 L1-9 探针不命中，F6 的 tuningsThisGame 命中且**跨回合不清零**", async () => {
    const point = (await reachActionPoint(7))!
    const { slate, tuning, declareEnd } = controlledSlate(point.actions, 2)
    const rules: DecisionRuleV1[] = [
      { priority: 1, when: [{ field: "self.tuningsThisGame", op: ">=", value: 2 }], then: { action_case: "declareEnd" }, reason: "F6 探针：调和两次后收尾" },
      { priority: 2, when: [{ field: "self.diceSpentThisTurn", op: ">=", value: 1 }], then: { action_case: "declareEnd" }, reason: "L1-9 探针：花过骰就收尾（调和不该触发它）" },
      { priority: 3, then: { action_case: "elementalTuning" }, reason: "调和" },
    ]
    const view = exposeState(point.state.currentTurn, point.state) as PbViewState
    const { chosen } = await runSteps(point, [
      { actions: slate },
      { actions: slate },
      { actions: slate },
      { actions: slate, view: nextTurnView(view) }, // 回合键变化
    ], makePlan(rules))
    expect(chosen[0]).toBe(tuning)      // 调和：净支出 0
    expect(chosen[1]).toBe(tuning)      // 仍 0 ⇒ L1-9 探针（priority 2）**不**命中
    expect(chosen[2]).toBe(declareEnd)  // F6 到 2 ⇒ priority 1 命中
    expect(chosen[3]).toBe(declareEnd)  // 回合键变化后 F6 **仍是 2** ⇒ 依旧命中（不清零）
  }, 90000)

  it("turn 键变化清零 L1-9 计数（F6 另行验证不受影响）", async () => {
    const point = (await reachActionPoint(7))!
    const { slate, useSkill, declareEnd } = controlledSlate(point.actions, 2)
    const rules: DecisionRuleV1[] = [
      { priority: 1, when: [{ field: "self.diceSpentThisTurn", op: ">=", value: 2 }], then: { action_case: "declareEnd" }, reason: "L1-9 探针" },
      { priority: 2, then: { action_case: "useSkill" }, reason: "正常出手" },
    ]
    const view = exposeState(point.state.currentTurn, point.state) as PbViewState
    const { chosen } = await runSteps(point, [
      { actions: slate },
      { actions: slate },
      { actions: slate, view: nextTurnView(view) },
    ], makePlan(rules))
    expect(chosen).toEqual([useSkill, declareEnd, useSkill]) // 第三拍：计数已清零 ⇒ 又出手
  }, 90000)
})

// ── 4) 硬闸：滤除 / 幸免 / 未声明逐字节不变 ──────────────────────────────

describe("L1-9：预算硬闸（`budget.perTurn[]`）", () => {
  /** 规则链：命中 useSkill（耗骰）；预算 when = 恒真（`round >= 1`） ⇒ 每回合都受配额管 */
  const skillRule: DecisionRuleV1[] = [{ priority: 1, then: { action_case: "useSkill" }, reason: "出手" }]
  const alwaysBudget = (diceMax: number): GamePlanV1["budget"] => ({
    perTurn: [{ when: [{ field: "round", op: ">=", value: 1 }], diceMax }],
  })

  it("命中但未打满 ⇒ 不滤（选择与不声明 budget 一致，仅多一个 `budget` 读数键）", async () => {
    const point = (await reachActionPoint(7))!
    const { slate, useSkill } = controlledSlate(point.actions, 2)
    const off = await runSteps(point, [{ actions: slate }], makePlan(skillRule))
    const on = await runSteps(point, [{ actions: slate }], makePlan(skillRule, { budget: alwaysBudget(5) }))
    expect(off.chosen[0]).toBe(useSkill)
    expect(on.chosen[0]).toBe(useSkill)
    expect(off.entries[0]).not.toHaveProperty("budget")
    expect(on.entries[0].budget).toEqual({ spent: 0, max: 5, entry: 0, hit: false })
    // 去掉读数键 ⇒ 逐字节一致（声明一条不命中/未打满的配额不改变任何行为）
    expect(JSON.stringify(on.trace.entries.map(withoutBudgetKey)))
      .toBe(JSON.stringify(off.trace.entries.map(withoutBudgetKey)))
  }, 90000)

  it("打满 ⇒ 耗骰候选被滤除：then=useSkill 零命中 ⇒ 兜底 declareEnd；trace 落 hit/filtered", async () => {
    const point = (await reachActionPoint(7))!
    const { slate, useSkill, declareEnd } = controlledSlate(point.actions, 2)
    const { chosen, entries } = await runSteps(point, [
      { actions: slate },
      { actions: slate },
    ], makePlan(skillRule, { budget: alwaysBudget(2) }))
    expect(chosen[0]).toBe(useSkill)
    expect(entries[0].budget).toEqual({ spent: 0, max: 2, entry: 0, hit: false })
    // 第二拍：spent == 2 ⇒ 闸打满 ⇒ 耗骰候选（useSkill）被滤 ⇒ 树规则零命中 ⇒ 兜底
    const second = entries[1].budget
    expect(second?.hit).toBe(true)
    expect(second?.spent).toBe(2)
    expect(second?.max).toBe(2)
    expect(second?.entry).toBe(0)
    expect(second?.filtered).toBe(1)          // 唯一被滤掉的是 useSkill（净支出 2）
    expect(chosen[1]).toBe(declareEnd)        // declareEnd 仍可选
    expect(entries[1].fallbackUsed).toBe(true)
    // 被闸滤掉的耗骰候选按「availability（良性）」归类，而不是 constraint（死规则）
    expect(entries[1].thenMiss).toHaveLength(1)
    expect(entries[1].thenMissAvailability).toEqual(entries[1].thenMiss)
  }, 90000)

  it("零费候选不受闸：then=playCard（零费）在同一闸下仍被选中", async () => {
    const point = (await reachActionPoint(7))!
    const { slate, freeCard } = controlledSlate(point.actions, 2)
    const rules: DecisionRuleV1[] = [{ priority: 1, then: { action_case: "playCard" }, reason: "打牌" }]
    const { chosen, entries } = await runSteps(point, [
      { actions: slate },
      { actions: slate },
    ], makePlan(rules, { budget: alwaysBudget(2) }))
    expect(chosen[0]).toBe(freeCard)   // 零费 ⇒ 净支出 0
    expect(entries[1].budget).toEqual({ spent: 0, max: 2, entry: 0, hit: false })
    expect(chosen[1]).toBe(freeCard)   // 仍未打满 ⇒ 照常可选
  }, 90000)

  it("`budget` 段缺失 / 配额 when 不命中 ⇒ 行为与读数完全不变（trace 无 budget 键）", async () => {
    const point = (await reachActionPoint(7))!
    const { slate, useSkill } = controlledSlate(point.actions, 2)
    const noBudget = await runSteps(point, [{ actions: slate }, { actions: slate }], makePlan(skillRule))
    const unmatch = await runSteps(point, [{ actions: slate }, { actions: slate }],
      makePlan(skillRule, { budget: { perTurn: [{ when: [{ field: "plan.flag.never_set", op: "==", value: true }], diceMax: 1 }] } }))
    expect(noBudget.chosen).toEqual([useSkill, useSkill])
    expect(unmatch.chosen).toEqual([useSkill, useSkill]) // 配额不命中 ⇒ 硬闸不发生
    for (const e of noBudget.entries) expect(e).not.toHaveProperty("budget")
    for (const e of unmatch.entries) expect(e).not.toHaveProperty("budget")
    expect(JSON.stringify(unmatch.trace.entries)).toBe(JSON.stringify(noBudget.trace.entries))
  }, 90000)

  it("首条命中生效（数组序）：两条同真配额取第一条的 diceMax", async () => {
    const point = (await reachActionPoint(7))!
    const { slate } = controlledSlate(point.actions, 2)
    const budget: GamePlanV1["budget"] = {
      perTurn: [
        { when: [{ field: "round", op: ">=", value: 1 }], diceMax: 9 },
        { when: [{ field: "round", op: ">=", value: 1 }], diceMax: 1 },
      ],
    }
    const { entries } = await runSteps(point, [{ actions: slate }], makePlan(skillRule, { budget }))
    expect(entries[0].budget).toEqual({ spent: 0, max: 9, entry: 0, hit: false })
  }, 90000)
})

// ── 5) 端到端：合成对局批跑 ⇒ 配额违规次数 = 0 ───────────────────────────

describe("L1-9：端到端（真实对局批跑，配额违规 = 0）", () => {
  it("声明 budget 的树跑 2 局：逐条扫 trace，hit 条目的选中动作必须零净支出", async () => {
    const dir = mkdtempSync(join(tmpdir(), "budget-e2e-"))
    try {
      // 配额只在**同一动作窗口内**能被打满（回合键变化清零计数器）：慢动作一执行完窗口就
      // 结束（下一次决策已是新窗口 ⇒ 计数已清零）。能贡献"已花骰数"的窗口内动作 = 快速牌
      // （料理 / 武器 / 圣遗物一律 fast）+ 快速技能；故这里用"先打一张快速牌、再想出手"的
      // 规则序把闸逼出来（`diceMax: 1` ⇒ 一张 1 费快速牌打完就超配额）。
      const rules: DecisionRuleV1[] = [
        { priority: 1, then: { action_case: "playCard", card_tag: "food" }, reason: "快速料理" },
        { priority: 2, then: { action_case: "playCard", card_tag: "weapon" }, reason: "武器（快速）" },
        { priority: 3, then: { action_case: "playCard", card_tag: "artifact" }, reason: "圣遗物（快速）" },
        { priority: 4, then: { action_case: "useSkill" }, reason: "出手（耗骰 ⇒ 配额打满后被滤）" },
      ]
      await runPlanBatch({
        plan: makePlan(rules, { budget: { perTurn: [{ when: [{ field: "round", op: ">=", value: 1 }], diceMax: 1 }] } }),
        opponent: { type: "mirror" },
        opponentDeckCode: DECK0,
        games: 2,
        seedBase: 9310,
        outDir: dir,
      })
      let budgetEntries = 0
      let hitEntries = 0
      let violations = 0
      let filteredTotal = 0
      for (const game of ["game-0001", "game-0002"]) {
        const trace = JSON.parse(await readFile(join(dir, game, "plan_trace.json"), "utf-8")) as PlanTraceFile
        expect(trace.entries.length).toBeGreaterThan(0)
        for (const e of trace.entries) {
          if (e.budget === undefined) continue
          budgetEntries++
          expect(e.budget.spent).toBeGreaterThanOrEqual(0)
          filteredTotal += e.budget.filtered ?? 0
          if (!e.budget.hit) continue
          hitEntries++
          // 闸生效 ⇒ 选中动作必须是**零净支出**面：declareEnd / 调和 /（被减费到 0 的）牌。
          // 这里的判据只用 trace 可读字段（`costSum` 是**卡面定价**，减费牌可能 >0 而实付 0），
          // 故零费候选的精确语义由上面的受控 slate 单测钉住，本处取保守判据。
          const c = e.chosen
          expect(c).not.toBeNull()
          const free = c!.actionCase === "declareEnd"
            || c!.actionCase === "elementalTuning"
            || (c!.actionCase === "playCard" && (c!.costSum ?? 0) === 0)
          if (!free) violations++
        }
      }
      expect(budgetEntries).toBeGreaterThan(0)  // 配额确实被求值过（键只在配额命中时落）
      expect(hitEntries).toBeGreaterThan(0)     // 闸确实触发过
      expect(violations).toBe(0)                // 验收：配额违规次数 = 0
      // 双保险：闸触发过的对局里确实出现了被滤除的候选（不是空转）
      expect(filteredTotal).toBeGreaterThan(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 300000)
})
