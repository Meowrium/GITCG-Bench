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
 * opp.estimate.* 的 PlanPlayerIO 接线测试（opp-estimate.ts → fields.ts → 主规则求值路径）。
 *
 * 历史教训（2026-10-04）：字段求值上下文在 plan-player-io.ts 有**多个构造点**
 * （choosePlanAction 主链的 layerCtxs / fieldContext / intentFieldsForEarlyExit），
 * 只接其中一个会导致「trace 有读数、规则永不命中」的假接通——本文件即防回归。
 */

import { beforeAll, describe, expect, it } from "vitest"
import { CURRENT_VERSION, type DeckConfig } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { SandboxRunner } from "../../sandbox/runner.js"
import { PolicyPlayerIO } from "../io/policy-player-io.js"
import { BaselinePolicy } from "../policy/baseline-policy.js"
import { PlanPlayerIO } from "./plan-player-io.js"
import { cardCountMapOf } from "./fields.js"
import { classifyCardCategoryFromStaticPriors } from "../../learning/rl/static-priors.js"
import type { DecisionRuleV1, GamePlanV1 } from "./game-plan-v1.js"
import type { PlanTraceFile } from "./trace.js"

const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

const data = getData(CURRENT_VERSION)
const deck0 = DEFAULT_ASSETS_MANAGER.decode(DECK0) as DeckConfig
const deck1 = DEFAULT_ASSETS_MANAGER.decode(DECK1) as DeckConfig

const estPlan = (rules: DecisionRuleV1[]): GamePlanV1 => ({
  version: "GamePlanV1",
  planId: "oppestimate01",
  parentPlanId: null,
  createdAt: "2026-10-04T00:00:00.000Z",
  author: "manual",
  context: { deckCode: DECK0, opponent: { kind: "known_deck", deckCode: DECK1 } },
  predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: ["测试威胁"] },
  opening: { chooseActive: [], mulligan: [], reroll: [] },
  phases: [],
  rules,
  fallback: { policy: "conservative" },
})

async function runGame(plan: GamePlanV1, withOppDeck: boolean, seed = 7701): Promise<PlanTraceFile> {
  const runner = new SandboxRunner()
  const io = new PlanPlayerIO({
    side: 0,
    plan,
    gameData: data,
    ...(withOppDeck ? { opponentDeckCards: cardCountMapOf(deck1.cards) } : {}),
    trace: { planId: plan.planId, parentPlanId: plan.parentPlanId, side: 0, opponentPolicy: "baseline" },
  })
  const baselineIo = new PolicyPlayerIO({ side: 1, policy: new BaselinePolicy(), searchOptions: { enabled: false } })
  await runner.runOne([deck0, deck1], data, [io, baselineIo], { captureReplay: false, seed })
  return io.getTraceFile()
}

const actionEntriesOf = (trace: PlanTraceFile) => trace.entries.filter((e) => e.method === "action")

// 共享两局（各跑一次，降全套件高压下的时敏面）：恒真闸计划 / 无闸计划 × 有无牌表
const GATE_PLAN = estPlan([
  { priority: 1, when: [{ field: "opp.estimate.revealed", op: ">=", value: 0 }], then: { action_case: "useSkill", skill_type: "elemental_skill" }, reason: "est gate" },
  { priority: 90, when: [{ field: "dice.total", op: "<=", value: 2 }], then: { action_case: "declareEnd" }, reason: "兜底" },
])
const PLAIN_PLAN = estPlan([
  { priority: 90, when: [{ field: "dice.total", op: "<=", value: 2 }], then: { action_case: "declareEnd" }, reason: "兜底" },
])

let gateWithDeck: PlanTraceFile
let plainWithDeck: PlanTraceFile
let gateNoDeck: PlanTraceFile

describe("opp.estimate.* 接线测试（真实引擎对局）", () => {
  beforeAll(async () => {
    ;[gateWithDeck, plainWithDeck, gateNoDeck] = await Promise.all([
      runGame(GATE_PLAN, true),
      runGame(PLAIN_PLAN, true),
      runGame(GATE_PLAN, false),
    ])
  }, 120_000)

  it("注入对手牌表 ⇒ 主规则求值路径能读到估计字段（规则真实命中）", () => {
    expect(gateWithDeck.summary.perRuleHits["global:1"] ?? 0).toBeGreaterThan(0)
    // trace 键：action 条目带 compact oppEstimate（无 remainingCopies）
    const entries = actionEntriesOf(gateWithDeck)
    const withEst = entries.filter((e) => e.oppEstimate !== undefined)
    expect(withEst.length).toBeGreaterThan(0)
    expect(withEst[0].oppEstimate).not.toHaveProperty("remainingCopies")
    // 非 action 条目（opening 等）不带该键
    expect(gateWithDeck.entries.filter((e) => e.method !== "action" && e.oppEstimate !== undefined)).toEqual([])
  })

  it("首决策点 remaining = 对手牌表实际构成（deck-exact，非硬编码配比）", () => {
    const first = actionEntriesOf(plainWithDeck).find((e) => e.oppEstimate !== undefined)
    expect(first).toBeDefined()
    // 基准：用同一分类器对 deck1 逐张分类（与 classify-v48-decks 同口径）
    const want = { event: 0, equipment: 0, support: 0, food: 0, resonance: 0 }
    for (const id of deck1.cards) {
      const cat = classifyCardCategoryFromStaticPriors(id)
      if (cat) want[cat]++
    }
    // 首个 action 点之前对手可能已公开打牌（首回合我方后手时），故逐项 ≥ 关系 + 总量校验
    const got = first!.oppEstimate!
    for (const cat of Object.keys(want) as Array<keyof typeof want>) {
      expect(got.remaining[cat]).toBeLessThanOrEqual(want[cat])
    }
    expect(got.revealed).toBe(want.event + want.equipment + want.support + want.food + want.resonance
      - (got.remaining.event + got.remaining.equipment + got.remaining.support + got.remaining.food + got.remaining.resonance))
    // 回应桶已与牌表求交：四桶**不**恒相等（CryoHe 牌表对各桶覆盖不同）
    const buckets = Object.values(got.response)
    expect(new Set(buckets).size).toBeGreaterThan(1)
  })

  it("揭示跟踪：revealed 随对局单调不减且终值 > 0（baseline 对手会公开打牌）", () => {
    const seq = actionEntriesOf(plainWithDeck).map((e) => e.oppEstimate?.revealed).filter((v): v is number => v !== undefined)
    expect(seq.length).toBeGreaterThan(3)
    for (let i = 1; i < seq.length; i++) expect(seq[i]).toBeGreaterThanOrEqual(seq[i - 1])
    expect(seq[seq.length - 1]).toBeGreaterThan(0)
  })

  it("降级臂：不注入对手牌表 ⇒ opp.estimate.* 恒假（规则零命中）且条目无该键", () => {
    expect(gateNoDeck.summary.perRuleHits["global:1"] ?? 0).toBe(0)
    expect(gateNoDeck.entries.every((e) => e.oppEstimate === undefined)).toBe(true)
  })
})
