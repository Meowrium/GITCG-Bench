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
 * B8 座位一等输入（t27）单测。
 *
 * 契约：docs/records/proposed/architecture/2026-11-08-plan-randomness-and-seat-contract.md
 * 覆盖：字段求值（self.side / self.firstMoverThisRound）、undefined ⇒ 条件恒假（含 == false）、
 * 回合开始快照的五个分支、静态回放的 not-evaluable 诊断、批次边界的跨座成对拒收。
 */

import { describe, expect, it } from "vitest"
import { CURRENT_VERSION } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import {
  evaluateWhenCondition,
  isKnownPlanField,
  resolvePlanField,
  roundFirstMoverSnapshotOf,
  ROUND_FIRST_MOVER_UNSEEN,
  type PlanFieldContext,
  type PbViewState,
} from "./fields.js"
import { planReferencesSeatFields, runPlanBatch, whenFieldsOfPlan } from "./batch-runner.js"
import { replayPlan, seatFieldRuleKeysOfPlan, type ReplayCorpus } from "./plan-replay.js"

describe("V2 条件所在位置不改变座位检测", () => {
  const direct = [{ anyOf: [{ field: "self.side", op: "==", value: 0 }] }]
  it.each([
    { entry_when: direct }, { next: [{ condition: direct }] }, { success_when: direct },
    { fail_when: direct }, { interrupt_when: direct }, { script: { steps: [{ checkpoint: direct }] } },
    { rules: [{ when: [{ field: "round", op: ">", value: "$self.side" }] }] },
  ])("识别 $0", (intent) => expect(planReferencesSeatFields({ intents: [intent] })).toBe(true))
  it("不把说明文字判为字段引用", () => expect(planReferencesSeatFields({ intents: [{ reason: "$self.side" }] })).toBe(false))
})

function ctxOf(overrides: Partial<PlanFieldContext> = {}): PlanFieldContext {
  const state = {
    phase: 1,
    currentTurn: 0,
    roundNumber: 2,
    player: [
      { activeCharacterId: 11, character: [{ id: 11, definitionId: 1405, health: 10, energy: 2, entity: [], alive: true }], dice: [], handCard: [], pileCard: [], summon: [], support: [], combatStatus: [] },
      { activeCharacterId: 21, character: [{ id: 21, definitionId: 1305, health: 10, energy: 2, entity: [], alive: true }], dice: [], handCard: [], pileCard: [], summon: [], support: [], combatStatus: [] },
    ],
  } as unknown as PbViewState
  return {
    state,
    side: 0,
    phaseId: null,
    actionsTakenThisTurn: 1,
    gameData: getData(CURRENT_VERSION),
    ...overrides,
  }
}

describe("self.side（物理座位，整局不变）", () => {
  it("直接返回 PlanFieldContext.side，不从 seed / 先后手反推", () => {
    expect(resolvePlanField("self.side", ctxOf({ side: 0 }))).toBe(0)
    expect(resolvePlanField("self.side", ctxOf({ side: 1 }))).toBe(1)
    // 决策时刻 currentTurn 与座位无关
    expect(resolvePlanField("self.side", ctxOf({ side: 1 }))).toBe(1)
  })

  it("两个座位字段都是合法字段，且不受 sequenceFields:false 影响", () => {
    expect(isKnownPlanField("self.side")).toBe(true)
    expect(isKnownPlanField("self.firstMoverThisRound")).toBe(true)
    expect(isKnownPlanField("self.side", { sequenceFields: false })).toBe(true)
    expect(isKnownPlanField("self.firstMoverThisRound", { sequenceFields: false })).toBe(true)
    expect(isKnownPlanField("self.bogusSeatField")).toBe(false)
  })
})

describe("self.firstMoverThisRound（回合开始快照）", () => {
  it("快照存在 ⇒ roundFirstMover === side（我方 / 对手先手两种）", () => {
    expect(resolvePlanField("self.firstMoverThisRound", ctxOf({ side: 0, roundFirstMover: 0 }))).toBe(true)
    expect(resolvePlanField("self.firstMoverThisRound", ctxOf({ side: 0, roundFirstMover: 1 }))).toBe(false)
    expect(resolvePlanField("self.firstMoverThisRound", ctxOf({ side: 1, roundFirstMover: 1 }))).toBe(true)
    expect(resolvePlanField("self.firstMoverThisRound", ctxOf({ side: 1, roundFirstMover: 0 }))).toBe(false)
  })

  it("无快照 ⇒ undefined（回合 0 / 错过回合开始 / 静态回放）", () => {
    expect(resolvePlanField("self.firstMoverThisRound", ctxOf({ side: 0 }))).toBeUndefined()
    expect(resolvePlanField("self.firstMoverThisRound", ctxOf({ side: 1, roundFirstMover: undefined }))).toBeUndefined()
  })

  it("undefined ⇒ 引用它的原子条件一律为假，含 == false 与 != true（不得制造假匹配）", () => {
    const ctx = ctxOf({ side: 0 })
    expect(evaluateWhenCondition({ field: "self.firstMoverThisRound", op: "==", value: true }, ctx)).toBe(false)
    expect(evaluateWhenCondition({ field: "self.firstMoverThisRound", op: "==", value: false }, ctx)).toBe(false)
    expect(evaluateWhenCondition({ field: "self.firstMoverThisRound", op: "!=", value: true }, ctx)).toBe(false)
    // anyOf 的其他成员仍独立求值
    expect(evaluateWhenCondition({
      anyOf: [
        { field: "self.firstMoverThisRound", op: "==", value: true },
        { field: "self.side", op: "==", value: 0 },
      ],
    } as never, ctx)).toBe(true)
    expect(evaluateWhenCondition({
      anyOf: [
        { field: "self.firstMoverThisRound", op: "==", value: true },
        { field: "self.side", op: "==", value: 1 },
      ],
    } as never, ctx)).toBe(false)
  })

  it("有快照时条件按布尔正常求值", () => {
    expect(evaluateWhenCondition({ field: "self.firstMoverThisRound", op: "==", value: true }, ctxOf({ roundFirstMover: 0 }))).toBe(true)
    expect(evaluateWhenCondition({ field: "self.firstMoverThisRound", op: "==", value: false }, ctxOf({ roundFirstMover: 1 }))).toBe(true)
  })
})

describe("回合开始快照的判定（roundFirstMoverSnapshotOf）", () => {
  it("同一回合不改写（行动窗切换 / 快速动作 / 宣布结束都不触发）", () => {
    expect(roundFirstMoverSnapshotOf({ roundNumber: 3, currentTurn: 1, previousRoundNumber: 3 })).toBeNull()
  })

  it("回合 0（开局）⇒ undefined", () => {
    expect(roundFirstMoverSnapshotOf({ roundNumber: 0, currentTurn: 0, previousRoundNumber: ROUND_FIRST_MOVER_UNSEEN }))
      .toEqual({ roundFirstMover: undefined })
  })

  it("正常回合开始：记当刻 currentTurn（我方先手 / 对手先手）", () => {
    expect(roundFirstMoverSnapshotOf({ roundNumber: 1, currentTurn: 0, previousRoundNumber: 0 }))
      .toEqual({ roundFirstMover: 0 })
    expect(roundFirstMoverSnapshotOf({ roundNumber: 2, currentTurn: 1, previousRoundNumber: 1 }))
      .toEqual({ roundFirstMover: 1 })
  })

  it("首次观察就已在 >= 1 回合（错过回合开始）⇒ undefined，不追溯补猜", () => {
    expect(roundFirstMoverSnapshotOf({ roundNumber: 4, currentTurn: 0, previousRoundNumber: ROUND_FIRST_MOVER_UNSEEN }))
      .toEqual({ roundFirstMover: undefined })
  })
})

describe("静态回放：不注入快照 ⇒ 列出受影响的规则键（not-evaluable）", () => {
  it("seatFieldRuleKeysOfPlan 覆盖 global / phase / intent 三层，含 anyOf 成员", () => {
    const plan = {
      rules: [
        { priority: 0, when: [{ field: "self.firstMoverThisRound", op: "==", value: true }] },
        { priority: 1, when: [{ field: "self.side", op: "==", value: 0 }] },
      ],
      phases: [{ phaseId: "main", rules: [{ priority: 2, when: [{ anyOf: [{ field: "self.firstMoverThisRound", op: "==", value: false }] }] }] }],
      intents: [{ id: "aggr", rules: [{ priority: 3, when: [{ field: "self.firstMoverThisRound", op: "==", value: true }] }] }],
    }
    expect(seatFieldRuleKeysOfPlan(plan)).toEqual(["global:0", "phase:main:2", "intent:aggr:global:3"])
  })

  it("无引用 ⇒ 空数组；replayPlan 在无引用时不落键、有引用时落 seatFieldsNotEvaluable", () => {
    const emptyCorpus: ReplayCorpus = { side: 0, gameCount: 0, points: [], hasEval: false }
    const data = getData(CURRENT_VERSION)
    // replayPlan 需要可解码的 context（walkChain 会解对手牌表）；语料为空 ⇒ 只验形态键
    const context = {
      deckCode: "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA",
      opponent: { kind: "mirror" },
    }
    const plain = replayPlan({
      context,
      rules: [{ priority: 0, when: [{ field: "self.side", op: "==", value: 0 }] }],
    } as never, emptyCorpus, data)
    expect(plain.seatFieldsNotEvaluable).toBeUndefined()
    const seat = replayPlan({
      context,
      rules: [{ priority: 0, when: [{ field: "self.firstMoverThisRound", op: "==", value: true }] }],
    } as never, emptyCorpus, data)
    expect(seat.seatFieldsNotEvaluable).toEqual(["global:0"])
  })
})

describe("批次边界：引用座位字段必须同 seed 跨座成对", () => {
  const seatPlan = {
    version: "game-plan/v2",
    context: { deckCode: "AAA", opponent: { kind: "mirror" } },
    rules: [{ priority: 0, when: [{ field: "self.side", op: "==", value: 1 }], then: { kind: "declareEnd" } }],
  }

  it("whenFieldsOfPlan / planReferencesSeatFields 只读 when 的 field（reason 里提到不算）", () => {
    expect([...whenFieldsOfPlan(seatPlan)].sort()).toEqual(["self.side"])
    expect(planReferencesSeatFields(seatPlan)).toBe(true)
    expect(planReferencesSeatFields({ rules: [{ priority: 0, when: [{ field: "round", op: ">=", value: 2 }] }] })).toBe(false)
    expect(planReferencesSeatFields({
      rules: [{ priority: 0, when: [], then: { kind: "declareEnd", reason: "self.side 只是文案" } }],
    })).toBe(false)
  })

  it("未开 seatPairs / alternateFirstPlayer ⇒ 0 局之前拒收（不是 warning）", async () => {
    await expect(runPlanBatch({
      plan: seatPlan as never,
      games: 2,
      seedBase: 1,
      outDir: "/tmp/should-not-be-created",
      opponent: { type: "baseline" },
    } as never)).rejects.toThrow(/seatPairs/)
  })

  it("只开一个也不够（两个都必须 true）", async () => {
    await expect(runPlanBatch({
      plan: seatPlan as never,
      games: 2,
      seedBase: 1,
      outDir: "/tmp/should-not-be-created",
      opponent: { type: "baseline" },
      seatPairs: true,
    } as never)).rejects.toThrow(/alternateFirstPlayer/)
  })
})
