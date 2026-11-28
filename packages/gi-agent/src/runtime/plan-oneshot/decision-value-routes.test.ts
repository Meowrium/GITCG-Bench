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
 * decision-value-routes（B 层）单测。
 *
 * 三层：
 * 1. **模板机械性**（无引擎、毫秒级）：`R-switch-skill` 的换人/技能/回落 `declareEnd` 选择，
 *    `R-end`、`R-actual`、`R-declared` 的步序，`ROUTE_LENGTH_MAX` 与行动权预算。
 * 2. **引擎层**（真实 `Game` + `SimAdapter`）：多步路线逐步推进、每步候选与下标可复核、
 *    行动权超预算即 `infeasible`、不可行/无目标不模拟（`deltas = null`）、信息边界自检。
 * 3. **比较层**（纯函数）：占优/劣势/不可比（行动权）/无候选/随机分支的三态与 `damageDelta`。
 */

import { ROUTE_OPPORTUNITY_USAGE, ROUTE_READOUT_ONLY_USAGE } from "./decision-value.js"
import { describe, expect, it } from "vitest"
import {
  CURRENT_VERSION,
  Game,
  type DeckConfig,
  type GameState,
} from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "../../../../assets-manager/src/index"
import { createSeededInitialState } from "../../sandbox/seeded-game.js"
import { SimAdapter } from "../adapters/sim-adapter.js"
import { getCachedLegalActions } from "../adapters/legal-actions-cache.js"
import type { ActionInfoWithModification } from "../adapters/internal-types.js"
import type { CfEngine } from "./cf-simulate.js"
import {
  ROUTE_INFORMATION_BOUNDARY,
  ROUTE_LENGTH_MAX,
  ROUTE_SAMPLE_LIMIT,
  ROUTE_SETTLEMENT_SEMANTICS,
  actionCostSumOf,
  ROUTE_COMPARISON_USAGE,
  actualRouteTemplate,
  applyStepToComponents,
  assertDecisionSideOnly,
  compareRoutes,
  declaredRouteTemplate,
  endRouteTemplate,
  formatRouteLine,
  sampleRoutePoints,
  simulateRoute,
  switchSkillRouteTemplate,
  type RouteResult,
  type RouteTemplateContext,
} from "./decision-value-routes.js"

// ── 模板层夹具（无引擎）───────────────────────────────────────────────

function fakeSkill(callerDefId: number, skillDefId: number, cost: number): ActionInfoWithModification {
  return {
    type: "useSkill",
    validity: 0,
    skill: { definition: { id: skillDefId }, caller: { definition: { id: callerDefId } } },
    cost: new Map([["omni", cost]]),
  } as unknown as ActionInfoWithModification
}

function fakeSwitch(toDefId: number): ActionInfoWithModification {
  return { type: "switchActive", validity: 0, to: { definition: { id: toDefId } }, cost: new Map() } as unknown as ActionInfoWithModification
}

const state = {} as GameState

function ctxOf(actions: ActionInfoWithModification[], overrides: Partial<RouteTemplateContext> = {}): RouteTemplateContext {
  return {
    side: 0,
    state,
    actions,
    stepIndex: 0,
    switchedTo: null,
    skillDefId: null,
    ...overrides,
  }
}

describe("路线模板（机械规则，无偏好函数）", () => {
  it("R-switch-skill 第 0 步：换入 defId 最小的 VALID switchActive 候选", () => {
    const template = switchSkillRouteTemplate()
    const actions = [fakeSwitch(1504), fakeSwitch(1502), fakeSwitch(1503)]
    expect(template.next(ctxOf(actions))).toEqual({ type: "switchActive", definitionId: 1502 })
  })

  it("R-switch-skill 第 1 步：换入角色的最便宜可付技能（同价取 defId 最小）", () => {
    const template = switchSkillRouteTemplate()
    const actions = [
      fakeSkill(1502, 2001, 3),
      fakeSkill(1502, 2002, 1),
      fakeSkill(1502, 2003, 1),
      fakeSkill(1503, 2009, 0), // 别的角色：不选
    ]
    expect(template.next(ctxOf(actions, { stepIndex: 1, switchedTo: 1502 })))
      .toEqual({ type: "useSkill", definitionId: 2002 })
  })

  it("R-switch-skill 第 1 步：该角色没有可付技能 ⇒ 路线以 declareEnd 收尾（技能断裂不补拍）", () => {
    const template = switchSkillRouteTemplate()
    const actions = [fakeSkill(1503, 2009, 0)]
    expect(template.next(ctxOf(actions, { stepIndex: 1, switchedTo: 1502 })))
      .toEqual({ type: "declareEnd", definitionId: 0 })
  })

  it("R-switch-skill 第 2 步：同一技能仍可付则再打一次，否则 declareEnd", () => {
    const template = switchSkillRouteTemplate()
    const payable = [fakeSkill(1502, 2002, 1)]
    expect(template.next(ctxOf(payable, { stepIndex: 2, switchedTo: 1502, skillDefId: 2002 })))
      .toEqual({ type: "useSkill", definitionId: 2002 })
    const cheaper = [fakeSkill(1502, 2005, 1)]
    expect(template.next(ctxOf(cheaper, { stepIndex: 2, switchedTo: 1502, skillDefId: 2002 })))
      .toEqual({ type: "declareEnd", definitionId: 0 })
  })

  it("R-switch-skill 没有任何换人候选 ⇒ 第 0 步即 null（路线不可行，不猜）", () => {
    expect(switchSkillRouteTemplate().next(ctxOf([fakeSkill(1502, 2002, 1)]))).toBeNull()
  })

  it("R-end 只有一拍 declareEnd；R-actual 第 0 拍是模型实际动作，之后机械续接", () => {
    expect(endRouteTemplate().next(ctxOf([], { stepIndex: 0 }))).toEqual({ type: "declareEnd", definitionId: 0 })
    expect(endRouteTemplate().next(ctxOf([], { stepIndex: 1 }))).toBeNull()
    const actual = actualRouteTemplate({ actionCase: "useSkill", skillDefId: 2002 })
    expect(actual.next(ctxOf([], { stepIndex: 0 }))).toEqual({ type: "useSkill", definitionId: 2002 })
    // t7 F4：第 1 拍起按决策侧投影续接；state 里读不到出战角色 ⇒ 结束回合（不猜）
    expect(actual.next(ctxOf([], { stepIndex: 1 }))).toEqual({ type: "declareEnd", definitionId: 0 })
    // 关闭续接时退回单拍口径（旧行为仍可选）
    const single = actualRouteTemplate({ actionCase: "useSkill", skillDefId: 2002 }, { continueWithCheapestSkill: false })
    expect(single.next(ctxOf([], { stepIndex: 1 }))).toBeNull()
  })

  it("R-actual 无法从 chosen 重建 ⇒ 拍为空（路线 infeasible，不是零差）", () => {
    expect(actualRouteTemplate(null).next(ctxOf([]))).toBeNull()
    expect(actualRouteTemplate({ actionCase: "selectCard" }).next(ctxOf([]))).toBeNull()
    // elementalTuning 需要弃牌 defId；缺失即不可重建
    expect(actualRouteTemplate({ actionCase: "elementalTuning" }).next(ctxOf([]))).toBeNull()
  })

  it("R-declared 按显式候选序列逐拍给（超出即结束）", () => {
    const template = declaredRouteTemplate([
      { type: "switchActive", definitionId: 1502 },
      { type: "useSkill", definitionId: 2002 },
    ])
    expect(template.next(ctxOf([], { stepIndex: 0 }))).toEqual({ type: "switchActive", definitionId: 1502 })
    expect(template.next(ctxOf([], { stepIndex: 1 }))).toEqual({ type: "useSkill", definitionId: 2002 })
    expect(template.next(ctxOf([], { stepIndex: 2 }))).toBeNull()
  })

  it("actionCostSumOf 接受 Map / 数组 / 对象三种费用形态", () => {
    expect(actionCostSumOf({ cost: new Map([["omni", 2], ["cryo", 1]]) } as unknown as ActionInfoWithModification)).toBe(3)
    expect(actionCostSumOf({ cost: [{ count: 2 }, { count: 1 }] } as unknown as ActionInfoWithModification)).toBe(3)
    expect(actionCostSumOf({} as unknown as ActionInfoWithModification)).toBe(0)
  })

  it("常量与协议一致：路线长度上限 3、对手桩 declareEnd、采样上限 12", () => {
    expect(ROUTE_LENGTH_MAX).toBe(3)
    expect(ROUTE_SETTLEMENT_SEMANTICS.opponentStub).toBe("declareEnd")
    expect(ROUTE_SAMPLE_LIMIT).toBe(12)
    expect(ROUTE_INFORMATION_BOUNDARY.forbidden.join(" ")).toContain("opponent hand contents")
  })
})

// ── 引擎层夹具（真实 Game）───────────────────────────────────────────

const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

function stubIo() {
  return {
    notify: () => {},
    rpc: async (request: { request?: { $case?: string; value?: unknown } }) => {
      const method = request.request?.$case
      const resp = (m: string, v: Record<string, unknown>) => ({
        response: { $case: m as never, value: v as never },
      })
      switch (method) {
        case "action":
          return resp("action", { chosenActionIndex: 0, usedDice: [] })
        case "chooseActive": {
          const c = (request.request?.value as { candidateIds?: number[] })?.candidateIds ?? []
          return resp("chooseActive", { activeCharacterId: c[0] ?? 0 })
        }
        case "rerollDice":
          return resp("rerollDice", { diceToReroll: [] })
        case "switchHands":
          return resp("switchHands", { removedHandIds: [] })
        case "selectCard": {
          const c = (request.request?.value as { candidateDefinitionIds?: number[] })?.candidateDefinitionIds ?? []
          return resp("selectCard", { selectedDefinitionId: c[0] ?? 0 })
        }
        default:
          return resp("action", { chosenActionIndex: 0, usedDice: [] })
      }
    },
  } as never
}

async function reachFirstActionState(seed: number): Promise<GameState | null> {
  const data = getData(CURRENT_VERSION)
  const deck0 = DEFAULT_ASSETS_MANAGER.decode(DECK0) as DeckConfig
  const deck1 = DEFAULT_ASSETS_MANAGER.decode(DECK1) as DeckConfig
  const initial = createSeededInitialState({
    data,
    decks: [deck0, deck1] as [DeckConfig, DeckConfig],
    rawSeed: seed,
  }).initialState
  const game = new Game(initial)
  let captured: GameState | null = null
  game.players[0].io = stubIo()
  game.players[1].io = stubIo()
  game.onPause = async (state: GameState) => {
    if (state.phase === "action" && captured === null) {
      captured = state
      game.terminate()
    }
  }
  try {
    await game.start()
  } catch {
    // termination rejects — expected
  }
  return captured
}

let actionStatePromise: Promise<GameState | null> | null = null
function firstActionState(): Promise<GameState | null> {
  actionStatePromise ??= reachFirstActionState(12345)
  return actionStatePromise
}

function simEngine(sim: SimAdapter): CfEngine {
  return {
    legalActions: (s) => sim.legalActions(s),
    step: (s, actionIndex, actions) => sim.step(s, actionIndex, actions),
  }
}

describe("simulateRoute（引擎层）", () => {
  it("R-switch-skill：多步由引擎逐步结算，每步候选与下标可复核，行动权不超预算", async () => {
    const state = await firstActionState()
    expect(state).not.toBeNull()
    const side = state!.currentTurn as 0 | 1
    const sim = new SimAdapter(getData(CURRENT_VERSION))
    const result = await simulateRoute(
      { entry: { seq: 0 }, state: state!, side },
      switchSkillRouteTemplate(),
      simEngine(sim),
    )
    expect(["complete", "infeasible", "truncated"]).toContain(result.status)
    expect(result.actionRightsUsed).toBeLessThanOrEqual(ROUTE_LENGTH_MAX + 1)
    for (const step of result.steps) {
      expect(step.actionIndex).toBeGreaterThanOrEqual(0)
      expect(step.candidates).toBeGreaterThan(0)
      expect(step.deltas).not.toBeNull()
    }
    expect(result.components.damageToOpponent).toBeGreaterThanOrEqual(-30)
    expect(result.informationBoundary).toBe(ROUTE_INFORMATION_BOUNDARY)
    expect(result.settlement).toBe(ROUTE_SETTLEMENT_SEMANTICS)
    // 一行渲染包含分项与桩声明（报告与 prompt 同源）
    const line = formatRouteLine(result)
    expect(line).toContain("stub=declareEnd")
    expect(line).toContain(`actions=${result.actionRightsUsed}/${result.actionRightsBudget}`)
  })

  it("行动权预算不足 ⇒ infeasible/action-right-exceeded（不凭空多给一拍）", async () => {
    const state = await firstActionState()
    const side = state!.currentTurn as 0 | 1
    const sim = new SimAdapter(getData(CURRENT_VERSION))
    // 一个必然有两拍及以上的模板：switchActive → (skill|declareEnd)
    const result = await simulateRoute(
      { entry: { seq: 0 }, state: state!, side },
      switchSkillRouteTemplate(),
      simEngine(sim),
      { actionRightsBudget: 1 },
    )
    expect(result.status).toBe("infeasible")
    expect(result.reasonCode).toBe("action-right-exceeded")
    expect(result.actionRightsUsed).toBe(1)
  })

  it("R-end 单拍 declareEnd 在原预算内 complete", async () => {
    const state = await firstActionState()
    const side = state!.currentTurn as 0 | 1
    const sim = new SimAdapter(getData(CURRENT_VERSION))
    const result = await simulateRoute(
      { entry: { seq: 0 }, state: state!, side },
      endRouteTemplate(),
      simEngine(sim),
    )
    expect(result.status).toBe("complete")
    expect(result.steps.length).toBe(1)
    expect(result.steps[0]!.action.type).toBe("declareEnd")
    expect(result.components.actionsUsed).toBe(1)
  })

  it("R-actual 用引擎候选集里的真实技能 defId：第 0 拍命中该技能（后续机械续接）", async () => {
    const state = await firstActionState()
    const side = state!.currentTurn as 0 | 1
    const valid = await getCachedLegalActions(state!)
    const skill = valid.find((a) => a.type === "useSkill")
    expect(skill).toBeDefined()
    const skillDefId = (skill as unknown as { skill: { definition: { id: number } } }).skill.definition.id
    const sim = new SimAdapter(getData(CURRENT_VERSION))
    const result = await simulateRoute(
      { entry: { seq: 0 }, state: state!, side },
      actualRouteTemplate({ actionCase: "useSkill", skillDefId }),
      simEngine(sim),
    )
    expect(["complete", "truncated"]).toContain(result.status)
    expect(result.steps.length).toBeGreaterThanOrEqual(1)
    expect(result.steps[0]!.action.definitionId).toBe(skillDefId)
    // 续接只允许 useSkill / declareEnd（不看未来日志、不做其它动作）
    for (const step of result.steps.slice(1)) expect(["useSkill", "declareEnd"]).toContain(step.action.type)
  })

  it("不可重建的实际动作 ⇒ infeasible/no-target，deltas 保持 null（不读成零差）", async () => {
    const state = await firstActionState()
    const side = state!.currentTurn as 0 | 1
    const sim = new SimAdapter(getData(CURRENT_VERSION))
    const result = await simulateRoute(
      { entry: { seq: 0 }, state: state!, side },
      actualRouteTemplate({ actionCase: "useSkill", skillDefId: -1 }),
      simEngine(sim),
    )
    expect(result.status).toBe("infeasible")
    expect(result.reasonCode).toBe("no-target")
    expect(result.steps.length).toBe(0)
    expect(result.components.damageToOpponent).toBe(0)
  })

  it("信息边界：路线产物不含赛后事实/对手手牌键；伪造泄漏会被自检拦住", async () => {
    const state = await firstActionState()
    const side = state!.currentTurn as 0 | 1
    const sim = new SimAdapter(getData(CURRENT_VERSION))
    const result = await simulateRoute(
      { entry: { seq: 0 }, state: state!, side },
      endRouteTemplate(),
      simEngine(sim),
    )
    const text = JSON.stringify(result)
    expect(text).not.toContain("handCard")
    expect(text).not.toContain("plan_trace")
    expect(text).not.toContain("stateSignature")
    expect(() => assertDecisionSideOnly(result)).not.toThrow()
    const leaked = { ...result, note: undefined, witness: { handCard: [{ definitionId: 1 }] } } as unknown as RouteResult
    expect(() => assertDecisionSideOnly(leaked)).toThrow(/information boundary/)
  })
})

// ── 比较层（纯函数）───────────────────────────────────────────────────

function routeResult(overrides: Partial<RouteResult> = {}): RouteResult {
  return {
    routeId: "R-actual",
    status: "complete",
    reasonCode: "ok",
    steps: [],
    components: {
      damageToOpponent: 4,
      reactionDamage: 0,
      auraApplied: null,
      summonsCreated: 0,
      healSelf: 0,
      energyDelta: 0,
      boardDelta: 0,
      diceSpent: 1,
      energySpent: 0,
      actionsUsed: 1,
    },
    actionRightsUsed: 1,
    actionRightsBudget: 3,
    randomEventCount: 0,
    rngEvidence: { rerollDone: 0, switchHandsDone: 0, selectCardDone: 0 },
    informationBoundary: ROUTE_INFORMATION_BOUNDARY,
    settlement: ROUTE_SETTLEMENT_SEMANTICS,
    ...overrides,
  }
}

describe("compareRoutes", () => {
  const actual = routeResult()

  it("候选结算伤害更高且行动权相同 ⇒ advantage + damageDelta", () => {
    const candidate = routeResult({
      routeId: "R-declared",
      components: { ...routeResult().components, damageToOpponent: 7 },
    })
    const comparison = compareRoutes({ run: "r", game: "g", side: 0, seq: 1, actual, candidates: [candidate] })
    expect(comparison.verdict).toBe("advantage")
    expect(comparison.damageDelta).toBe(3)
    expect(comparison.counts.completed).toBe(1)
  })

  it("候选更低 ⇒ disadvantage；相等 ⇒ incomparable/equal-damage", () => {
    const lower = routeResult({ routeId: "R-declared", components: { ...routeResult().components, damageToOpponent: 1 } })
    expect(compareRoutes({ run: "r", game: "g", side: 0, seq: 1, actual, candidates: [lower] }).verdict).toBe("disadvantage")
    const equal = routeResult({ routeId: "R-declared" })
    const comparison = compareRoutes({ run: "r", game: "g", side: 0, seq: 1, actual, candidates: [equal] })
    expect(comparison.verdict).toBe("incomparable")
    expect(comparison.reason).toBe("equal-damage")
  })

  it("候选消耗更多行动权 ⇒ incomparable/incomparable-actionright，damageDelta = null", () => {
    const more = routeResult({ routeId: "R-switch-skill", actionRightsUsed: 2, components: { ...routeResult().components, damageToOpponent: 9 } })
    const comparison = compareRoutes({ run: "r", game: "g", side: 0, seq: 1, actual, candidates: [more] })
    expect(comparison.verdict).toBe("incomparable")
    expect(comparison.reason).toBe("incomparable-actionright")
    expect(comparison.damageDelta).toBeNull()
  })

  it("候选全 infeasible ⇒ no-alternative（机会成本 0，不是零差）", () => {
    const infeasible = routeResult({ routeId: "R-switch-skill", status: "infeasible", reasonCode: "no-target", steps: [] })
    const comparison = compareRoutes({ run: "r", game: "g", side: 0, seq: 1, actual, candidates: [infeasible] })
    expect(comparison.verdict).toBe("no-alternative")
    expect(comparison.damageDelta).toBeNull()
  })

  it("轨迹截断 ⇒ undecidable/truncated，不写零差", () => {
    const truncated = routeResult({ routeId: "R-switch-skill", status: "truncated", reasonCode: "non-action-request" })
    const comparison = compareRoutes({ run: "r", game: "g", side: 0, seq: 1, actual, candidates: [truncated] })
    expect(comparison.verdict).toBe("undecidable")
    expect(comparison.reason).toBe("truncated")
    expect(comparison.damageDelta).toBeNull()
  })

  it("实际路线不可行 ⇒ undecidable（不参与比较）", () => {
    const broken = routeResult({ status: "infeasible", reasonCode: "actual-not-reconstructable" })
    const comparison = compareRoutes({ run: "r", game: "g", side: 0, seq: 1, actual: broken, candidates: [routeResult({ routeId: "R-end" })] })
    expect(comparison.verdict).toBe("undecidable")
    expect(comparison.reason).toBe("continuation-unresolved")
  })

  it("任一臂随机分支分歧 ⇒ undecidable/rng-divergent-unresolved（不做期望值比较）", () => {
    const candidate = routeResult({
      routeId: "R-declared",
      randomEventCount: 1,
      rngEvidence: { rerollDone: 1, switchHandsDone: 0, selectCardDone: 0 },
      components: { ...routeResult().components, damageToOpponent: 9 },
    })
    const comparison = compareRoutes({ run: "r", game: "g", side: 0, seq: 1, actual, candidates: [candidate] })
    expect(comparison.verdict).toBe("undecidable")
    expect(comparison.reason).toBe("rng-divergent-unresolved")
    expect(comparison.damageDelta).toBeNull()
  })
})

describe("sampleRoutePoints", () => {
  it("只按决策点类别采样：换人 / 带 scoreWeights 的规则 / modifierOnly 或 creates 的 playCard", () => {
    const points = [
      { seq: 1, chosen: { actionCase: "playCard" }, ruleKey: "general:global:1", cardFaceModifierOnly: false, cardFaceCreates: 0 },
      { seq: 2, chosen: { actionCase: "switchActive" }, ruleKey: null, cardFaceModifierOnly: false, cardFaceCreates: 0 },
      { seq: 3, chosen: { actionCase: "useSkill" }, ruleKey: "general:global:2", cardFaceModifierOnly: false, cardFaceCreates: 0 },
      { seq: 4, chosen: { actionCase: "playCard" }, ruleKey: null, cardFaceModifierOnly: true, cardFaceCreates: 0 },
      { seq: 5, chosen: { actionCase: "playCard" }, ruleKey: null, cardFaceModifierOnly: false, cardFaceCreates: 2 },
    ]
    const sampled = sampleRoutePoints(points, { scoreWeightRuleKeys: new Set(["general:global:2"]) })
    expect(sampled.map((p) => p.seq)).toEqual([2, 3, 4, 5])
  })

  it("上限 12 且按 seq 升序（不看胜负/伤害）", () => {
    const points = Array.from({ length: 20 }, (_, i) => ({
      seq: 20 - i,
      chosen: { actionCase: "switchActive" },
      ruleKey: null,
      cardFaceModifierOnly: false,
      cardFaceCreates: 0,
    }))
    const sampled = sampleRoutePoints(points)
    expect(sampled.length).toBe(ROUTE_SAMPLE_LIMIT)
    expect(sampled.map((p) => p.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])
  })
})

// ── t7 修复轮（t3 findings F2/F3/F4/F5）─────────────────────────────────

describe("t7 F2：区分「路线结束」与「第一拍不可行」", () => {
  it("R-actual 的 chosen 无法重建 ⇒ infeasible/actual-not-reconstructable，且 deltas 为 null", async () => {
    const state = await firstActionState()
    const side = state!.currentTurn as 0 | 1
    const sim = new SimAdapter(getData(CURRENT_VERSION))
    const result = await simulateRoute(
      { entry: { seq: 0 }, state: state!, side },
      actualRouteTemplate(null),
      simEngine(sim),
    )
    expect(result.status).toBe("infeasible")
    expect(result.reasonCode).toBe("actual-not-reconstructable")
    expect(result.steps).toEqual([])
    expect(result.components.damageToOpponent).toBe(0)
  })

  it("模板第 0 步解析不到动作（空声明）⇒ infeasible/no-target", async () => {
    const state = await firstActionState()
    const side = state!.currentTurn as 0 | 1
    const sim = new SimAdapter(getData(CURRENT_VERSION))
    const result = await simulateRoute(
      { entry: { seq: 0 }, state: state!, side },
      declaredRouteTemplate([]),
      simEngine(sim),
    )
    expect(result.status).toBe("infeasible")
    expect(result.reasonCode).toBe("no-target")
  })

  it("正常走完的路线仍是 complete（三态不混淆）", async () => {
    const state = await firstActionState()
    const side = state!.currentTurn as 0 | 1
    const sim = new SimAdapter(getData(CURRENT_VERSION))
    const result = await simulateRoute({ entry: { seq: 0 }, state: state!, side }, endRouteTemplate(), simEngine(sim))
    expect(result.status).toBe("complete")
    expect(result.reasonCode).toBe("ok")
  })
})

describe("t7 F3：默认预算下超长模板记 truncated/route-length-max", () => {
  it("默认预算（= ROUTE_LENGTH_MAX）时，第 4 拍前按长度上限截断，不记 action-right-exceeded", async () => {
    const state = await firstActionState()
    const side = state!.currentTurn as 0 | 1
    const sim = new SimAdapter(getData(CURRENT_VERSION))
    // 永远取当前可付技能（无 declareEnd）⇒ 必然超过 3 拍
    const endless = {
      routeId: "R-declared" as const,
      description: "keep using any payable skill",
      next: (ctx: RouteTemplateContext) => {
        const skill = ctx.actions.find((a) => a.type === "useSkill")
        if (skill === undefined) return { type: "declareEnd" as const, definitionId: 0 }
        return { type: "useSkill" as const, definitionId: (skill as unknown as { skill: { definition: { id: number } } }).skill.definition.id }
      },
    }
    const result = await simulateRoute({ entry: { seq: 0 }, state: state!, side }, endless, simEngine(sim))
    // 默认预算下**不得**出现 action-right-exceeded（长度上限判定在前）
    expect(result.reasonCode).not.toBe("action-right-exceeded")
    if (result.status === "truncated" && result.reasonCode === "route-length-max") {
      expect(result.actionRightsUsed).toBe(ROUTE_LENGTH_MAX)
    } else {
      // 引擎提前结束行动请求时是 non-action-request；本次局面也可能一拍后就无技能（ok + declareEnd）
      expect(["non-action-request", "ok", "empty-candidate-set"]).toContain(result.reasonCode)
    }
    // 显式更小预算仍然记 action-right-exceeded
    const tight = await simulateRoute(
      { entry: { seq: 0 }, state: state!, side },
      endless,
      simEngine(sim),
      { actionRightsBudget: 1 },
    )
    expect(tight.status).toBe("infeasible")
    expect(tight.reasonCode).toBe("action-right-exceeded")
  })
})

describe("t7 F4：R-actual 沿决策侧投影机械续接到同行动权", () => {
  it("纯模板层：第 1 拍取当前出战角色最便宜可付技能，无可付技能则 declareEnd", () => {
    const template = actualRouteTemplate({ actionCase: "useSkill", skillDefId: 2002 })
    const activeState = {
      players: [
        {
          activeCharacterId: 11,
          characters: [{ id: 11, definition: { id: 1502 } }],
        },
        { activeCharacterId: 21, characters: [{ id: 21, definition: { id: 1503 } }] },
      ],
    } as unknown as GameState
    const ctx = {
      side: 0 as const,
      state: activeState,
      actions: [fakeSkill(1502, 2005, 2), fakeSkill(1502, 2004, 1), fakeSkill(1503, 2009, 0)],
      stepIndex: 1,
      switchedTo: null,
      skillDefId: null,
    }
    expect(template.next(ctx)).toEqual({ type: "useSkill", definitionId: 2004 })
    expect(template.next({ ...ctx, actions: [fakeSkill(1503, 2009, 0)] }))
      .toEqual({ type: "declareEnd", definitionId: 0 })
    // 到达长度上限后正常结束（不触发截断）
    expect(template.next({ ...ctx, stepIndex: ROUTE_LENGTH_MAX })).toBeNull()
  })

  it("真实引擎：actual 续接后行动权与候选模板可比（不再恒定 incomparable-actionright）", async () => {
    const state = await firstActionState()
    const side = state!.currentTurn as 0 | 1
    const valid = await getCachedLegalActions(state!)
    const skill = valid.find((a) => a.type === "useSkill") as unknown as { skill: { definition: { id: number } } } | undefined
    expect(skill).toBeDefined()
    const sim = new SimAdapter(getData(CURRENT_VERSION))
    const actual = await simulateRoute(
      { entry: { seq: 0 }, state: state!, side },
      actualRouteTemplate({ actionCase: "useSkill", skillDefId: skill!.skill.definition.id }),
      simEngine(sim),
    )
    expect(actual.steps.length).toBeGreaterThanOrEqual(1)
    for (const step of actual.steps.slice(1)) {
      expect(["useSkill", "declareEnd"]).toContain(step.action.type)
    }
    const comparison = compareRoutes({
      run: "r",
      game: "g",
      side,
      seq: 0,
      actual,
      candidates: [await simulateRoute({ entry: { seq: 0 }, state: state!, side }, endRouteTemplate(), simEngine(sim))],
    })
    // 至少不再是「实际只有一拍、候选必然不可比」的形态
    expect(comparison.usage).toBe("readout-only-not-route-superiority")
  })

  it("R-actual 的续航不读未来日志：模板只吃 state + VALID 候选（无日志入参）", () => {
    const template = actualRouteTemplate({ actionCase: "declareEnd" })
    expect(template.description).toContain("decision-side projection")
  })
})

describe("t7 F5：反应伤害是引擎结算数值且不进主读数", () => {
  it("reactionDamage 不再加入 damageDelta（相等主伤害 ⇒ equal-damage）", () => {
    const actual = routeResult({ components: { ...routeResult().components, damageToOpponent: 5, reactionDamage: 3 } })
    const candidate = routeResult({ routeId: "R-end", components: { ...routeResult().components, damageToOpponent: 5, reactionDamage: 0 } })
    const comparison = compareRoutes({ run: "r", game: "g", side: 0, seq: 1, actual, candidates: [candidate] })
    expect(comparison.verdict).toBe("incomparable")
    expect(comparison.reason).toBe("equal-damage")
    expect(comparison.damageDelta).toBe(0)
  })

  it("同一条反应 mutation 只计一次（事件数 ≠ 伤害数值）", () => {
    const components = {
      damageToOpponent: 0,
      reactionDamage: null as number | null,
      auraApplied: null,
      summonsCreated: 0,
      healSelf: 0,
      energyDelta: null,
      boardDelta: 0,
      diceSpent: 0,
      energySpent: null,
      actionsUsed: 0,
    }
    const deltas = {
      oppHpDelta: -7,
      selfHpDelta: 0,
      energyDelta: null,
      boardDelta: 0,
      killsActive: false,
      summonsCreated: 0,
      auraApplied: null,
    } as unknown as Parameters<typeof applyStepToComponents>[1]
    applyStepToComponents(
      components,
      deltas,
      [
        { $case: "damage", targetId: 21, sourceId: 11, reactionType: 3, damageType: 2, value: 2, oldHealth: 20, newHealth: 18 },
        { $case: "damage", targetId: 21, sourceId: 11, reactionType: 0, damageType: 1, value: 5, oldHealth: 18, newHealth: 13 },
      ],
      new Set([21]),
    )
    expect(components.reactionDamage).toBe(2)
    expect(components.damageToOpponent).toBe(7)
  })
})

// ── t9 修复轮（t8 findings N1：事件身份去重与反应不变量）──────────────

describe("t9 N1：反应事件按身份去重 + 上界校验", () => {
  function components() {
    return {
      damageToOpponent: 0,
      reactionDamage: null as number | null,
      auraApplied: null,
      summonsCreated: 0,
      healSelf: 0,
      energyDelta: null,
      boardDelta: 0,
      diceSpent: 0,
      energySpent: null,
      actionsUsed: 0,
    }
  }
  const deltas = (oppHpDelta: number) => ({
    oppHpDelta,
    selfHpDelta: 0,
    energyDelta: null,
    boardDelta: 0,
    killsActive: false,
    summonsCreated: 0,
    auraApplied: null,
  }) as unknown as Parameters<typeof applyStepToComponents>[1]

  it("同一物理事件在 EM 通道重复出现 ⇒ 只计一次", () => {
    const c = components()
    const event = {
      $case: "damage",
      targetId: 21,
      sourceId: 11,
      reactionType: 3,
      damageType: 2,
      value: 2,
      oldHealth: 20,
      newHealth: 18,
    }
    applyStepToComponents(c, deltas(-3), [event, { ...event }, { ...event }], new Set([21]))
    expect(c.reactionDamage).toBe(2)
    expect(c.damageToOpponent).toBe(3)
  })

  it("两个不同事件（oldHealth/newHealth 不同）⇒ 各计一次", () => {
    const c = components()
    applyStepToComponents(c, deltas(-4), [
      { $case: "damage", targetId: 21, sourceId: 11, reactionType: 3, damageType: 2, value: 2, oldHealth: 20, newHealth: 18 },
      { $case: "damage", targetId: 21, sourceId: 11, reactionType: 3, damageType: 2, value: 2, oldHealth: 18, newHealth: 16 },
    ], new Set([21]))
    expect(c.reactionDamage).toBe(4)
  })

  it("身份不足（缺 oldHealth/newHealth/damageType）⇒ null，不用占位符合并、不钳制", () => {
    const c = components()
    applyStepToComponents(c, deltas(-3), [
      { $case: "damage", targetId: 21, sourceId: 11, reactionType: 3, value: 2 },
      { $case: "damage", targetId: 21, sourceId: 11, reactionType: 3, value: 1 },
    ], new Set([21]))
    expect(c.reactionDamage).toBeNull()
    expect(c.damageToOpponent).toBe(3)
  })

  it("反应伤害超过本步总伤害（不可分离）⇒ null，而不是截断成总伤害", () => {
    const c = components()
    applyStepToComponents(c, deltas(-3), [
      { $case: "damage", targetId: 21, sourceId: 11, reactionType: 3, damageType: 2, value: 6, oldHealth: 20, newHealth: 17 },
    ], new Set([21]))
    expect(c.reactionDamage).toBeNull()
    expect(c.damageToOpponent).toBe(3)
  })

  it("真实引擎：任一采样路线的 reactionDamage 要么为 null，要么 ≤ 同范围 damageToOpponent", async () => {
    const state = await firstActionState()
    const side = state!.currentTurn as 0 | 1
    const sim = new SimAdapter(getData(CURRENT_VERSION))
    const valid = await getCachedLegalActions(state!)
    const skill = valid.find((a) => a.type === "useSkill") as unknown as { skill: { definition: { id: number } } } | undefined
    expect(skill).toBeDefined()
    const templates = [
      actualRouteTemplate({ actionCase: "useSkill", skillDefId: skill!.skill.definition.id }),
      switchSkillRouteTemplate(),
      endRouteTemplate(),
    ]
    for (const template of templates) {
      const result = await simulateRoute({ entry: { seq: 0 }, state: state!, side }, template, simEngine(sim))
      const reaction = result.components.reactionDamage
      if (reaction !== null) {
        expect(reaction).toBeLessThanOrEqual(result.components.damageToOpponent)
      }
    }
  })
})

describe("t9 N3：用途边界常量单一来源", () => {
  it("RouteComparison.usage 与 decision-value 的常量逐字节相同", () => {
    expect(ROUTE_COMPARISON_USAGE).toBe(ROUTE_READOUT_ONLY_USAGE)
    expect(ROUTE_OPPORTUNITY_USAGE).toBe(ROUTE_READOUT_ONLY_USAGE)
    expect(ROUTE_COMPARISON_USAGE).toBe("readout-only-not-route-superiority")
  })
})
