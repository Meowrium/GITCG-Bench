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
 * cf-claim 单测（C4/C5）：解析四态、计数族、回注文案、以及**真实引擎**的 hit / miss 路径
 * （= 「证据不足时请求一次引擎步进」的机械通道）。
 */

import { describe, expect, it } from "vitest"
import { CURRENT_VERSION, Game, type DeckConfig, type GameState } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "../../../../assets-manager/src/index"
import { createSeededInitialState } from "../../sandbox/seeded-game.js"
import { SimAdapter } from "../adapters/sim-adapter.js"
import { getCachedLegalActions, getCachedLegalActionsWithMeta } from "../adapters/legal-actions-cache.js"
import { simulateCounterfactual, type CfEngine } from "./cf-simulate.js"
import { describeCfAction } from "./cf-probe.js"
import {
  CF_CLAIM_GUARDS,
  cfClaimCountersOf,
  evaluateCounterfactualClaim,
  formatCfClaimLine,
  formatCfClaimNote,
  needsEngineStep,
  parseCounterfactualClaim,
  type CfClaimContext,
} from "./cf-claim.js"

describe("parseCounterfactualClaim（unparsable 单独成桶）", () => {
  it("合法 action 断言：字段逐一收下", () => {
    const parsed = parseCounterfactualClaim({
      at: "game-0001#12",
      intervention: { type: "action", actionCase: "useSkill", definitionId: 12345 },
      prediction: { oppHpDelta: -3, killsActive: false },
      rationale: "预期这次战技能打掉 3 点",
    })
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.claim.at).toBe("game-0001#12")
      expect(parsed.claim.prediction).toEqual({ oppHpDelta: -3, killsActive: false })
      expect(parsed.claim.rationale).toContain("3 点")
    }
  })

  it("when 形态也解析成功（裁决阶段才记 no-target）", () => {
    const parsed = parseCounterfactualClaim({
      at: "seq:7",
      intervention: { type: "when", ruleRef: "global:2", condition: { field: "self.active.hp", op: ">=", value: 5 } },
      prediction: { boardDelta: 1 },
    })
    expect(parsed.ok).toBe(true)
  })

  it("不可解析：非对象 / 缺 at / 干预形态非法 / definitionId 非整数 / prediction 无可比对字段", () => {
    for (const raw of [
      null,
      "useSkill:1",
      [],
      { intervention: { type: "action", actionCase: "useSkill", definitionId: 1 }, prediction: { oppHpDelta: -1 } },
      { at: "", intervention: { type: "action", actionCase: "useSkill", definitionId: 1 }, prediction: { oppHpDelta: -1 } },
      { at: "game-0001#1", prediction: { oppHpDelta: -1 } },
      { at: "game-0001#1", intervention: { type: "bogus" }, prediction: { oppHpDelta: -1 } },
      { at: "game-0001#1", intervention: { type: "action", actionCase: "useSkill" }, prediction: { oppHpDelta: -1 } },
      { at: "game-0001#1", intervention: { type: "action", actionCase: "useSkill", definitionId: 1.5 }, prediction: { oppHpDelta: -1 } },
      { at: "game-0001#1", intervention: { type: "action", actionCase: "useSkill", definitionId: 1 }, prediction: {} },
      { at: "game-0001#1", intervention: { type: "action", actionCase: "useSkill", definitionId: 1 }, prediction: { killsActive: "yes" } },
      { at: "game-0001#1", intervention: { type: "when" }, prediction: { oppHpDelta: -1 } },
    ]) {
      expect(parseCounterfactualClaim(raw).ok).toBe(false)
    }
  })
})

describe("四态桶 / 计数族 / 回注文案（纯函数）", () => {
  const evals = [
    { status: "hit", hits: ["oppHpDelta"], misses: [] },
    { status: "miss", hits: [], misses: ["oppHpDelta"] },
    { status: "no-target", hits: [], misses: [], reason: "决策点解析不出" },
    { status: "unparsable", hits: [], misses: [], reason: "prediction 里没有一个可比对字段" },
  ] as const

  it("cfClaims = 四态之和（互斥且穷尽）", () => {
    const counters = cfClaimCountersOf(evals as never)
    expect(counters).toEqual({ cfClaims: 4, cfHit: 1, cfMiss: 1, cfNoTarget: 1, cfUnparsable: 1 })
    expect(counters.cfClaims)
      .toBe(counters.cfHit + counters.cfMiss + counters.cfNoTarget + counters.cfUnparsable)
  })

  it("空输入 ⇒ 全 0；note 为空串（调用方不追加）", () => {
    expect(cfClaimCountersOf([])).toEqual({ cfClaims: 0, cfHit: 0, cfMiss: 0, cfNoTarget: 0, cfUnparsable: 0 })
    expect(formatCfClaimNote([])).toBe("")
  })

  it("note 一行含四态读数，并附前 3 条 no-target/unparsable 的原因", () => {
    const note = formatCfClaimNote(evals as never)
    expect(note).toContain("counterfactual claims (4)")
    expect(note).toContain("1 hit / 1 miss / 1 no-target / 1 unparsable")
    expect(note).toContain("决策点解析不出")
    expect(note).toContain("unparsable(")
    expect(CF_CLAIM_GUARDS.length).toBeGreaterThanOrEqual(5)
    expect(needsEngineStep(evals as never)).toBe(true)
    expect(needsEngineStep([evals[2]!] as never)).toBe(false)
  })

  it("单条渲染：hit 列 hits、miss 列 misses、no-target 列 reason", () => {
    expect(formatCfClaimLine({
      status: "miss", hits: [], misses: ["oppHpDelta"],
      claim: { at: "g#1", intervention: { type: "action", actionCase: "useSkill", definitionId: 9 }, prediction: {} },
    })).toContain("misses=oppHpDelta")
    expect(formatCfClaimLine(evals[2] as never)).toContain("no-target")
  })
})

describe("evaluateCounterfactualClaim：no-target / unparsable 不需要引擎", () => {
  const unusedEngine = {
    legalActions: async () => { throw new Error("engine 不该被调用") },
    step: async () => { throw new Error("engine 不该被调用") },
  } as unknown as CfEngine

  it("unparsable：解析失败即返回 unparsable（不退化成 no-target）", async () => {
    const result = await evaluateCounterfactualClaim("nonsense", {
      side: 0, resolvePoint: () => null, engine: unusedEngine,
    })
    expect(result.status).toBe("unparsable")
    expect(result.reason).toBeTruthy()
  })

  it("when 干预 ⇒ no-target 并指出 plan-replay 去向", async () => {
    const result = await evaluateCounterfactualClaim({
      at: "seq:1",
      intervention: { type: "when", ruleRef: "global:0" },
      prediction: { oppHpDelta: -1 },
    }, { side: 0, resolvePoint: () => null, engine: unusedEngine })
    expect(result.status).toBe("no-target")
    expect(result.reason).toContain("plan-replay")
  })

  it("决策点解析不出 ⇒ no-target", async () => {
    const result = await evaluateCounterfactualClaim({
      at: "game-9999#1",
      intervention: { type: "action", actionCase: "useSkill", definitionId: 1 },
      prediction: { oppHpDelta: -1 },
    }, { side: 0, resolvePoint: () => null, engine: unusedEngine })
    expect(result.status).toBe("no-target")
    expect(result.reason).toContain("决策点解析不出")
  })
})

// ── 真实引擎：hit / miss（= 「证据不足时请求一次引擎步进」）─────────────

const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

function stubIo() {
  return {
    notify: () => {},
    rpc: async (request: { request?: { $case?: string; value?: unknown } }) => {
      const method = request.request?.$case
      const resp = (m: string, v: Record<string, unknown>) => ({ response: { $case: m as never, value: v as never } })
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

describe("evaluateCounterfactualClaim：真实引擎裁决（hit / miss）", () => {
  it("同一动作：预测同桶 ⇒ hit，改一个字段 ⇒ miss（逐字段列出）", async () => {
    const state = await reachFirstActionState(12345)
    expect(state).not.toBeNull()
    const side = state!.currentTurn as 0 | 1
    const valid = await getCachedLegalActions(state!)
    const skill = valid.find((action) => action.type !== "declareEnd")
    expect(skill).toBeDefined()
    const described = describeCfAction(skill!)
    const sim = new SimAdapter(getData(CURRENT_VERSION))
    const engine: CfEngine = {
      legalActions: (s) => sim.legalActions(s),
      allActions: async (s) => (await getCachedLegalActionsWithMeta(s)).full,
      step: (s, index, actions) => sim.step(s, index, actions),
    }
    const truth = await simulateCounterfactual(
      { entry: { seq: 0 }, state: state!, side },
      { kind: "actionIndex", actionIndex: valid.indexOf(skill!) },
      engine,
    )
    expect(truth.feasible).toBe(true)
    const deltas = truth.deltas!
    const ctx: CfClaimContext = {
      side,
      resolvePoint: (at) => (at === "game-0001#0" ? { state: state!, side } : null),
      engine,
    }
    const base = {
      at: "game-0001#0",
      intervention: {
        type: "action" as const,
        actionCase: described.description.type,
        definitionId: described.description.definitionId,
      },
    }
    // hit：预测取引擎真值（含 killsActive 布尔与整数 delta）
    const hit = await evaluateCounterfactualClaim({
      ...base,
      prediction: {
        oppHpDelta: deltas.oppHpDelta,
        selfHpDelta: deltas.selfHpDelta,
        boardDelta: deltas.boardDelta,
        killsActive: deltas.killsActive,
      },
    }, ctx)
    expect(hit.status).toBe("hit")
    expect(hit.actual).toBeDefined()
    expect(hit.misses).toEqual([])

    // miss：把 oppHpDelta 偏 3（跨桶）
    const miss = await evaluateCounterfactualClaim({
      ...base,
      prediction: { oppHpDelta: deltas.oppHpDelta - 3 },
    }, ctx)
    expect(miss.status).toBe("miss")
    expect(miss.misses).toContain("oppHpDelta")
    expect(miss.hits).toEqual([])
  }, 180000)

  it("干预动作不在候选里 ⇒ no-target（不跑引擎也不伪造 delta）", async () => {
    const state = await reachFirstActionState(12345)
    const side = state!.currentTurn as 0 | 1
    const sim = new SimAdapter(getData(CURRENT_VERSION))
    const engine: CfEngine = {
      legalActions: (s) => sim.legalActions(s),
      allActions: async (s) => (await getCachedLegalActionsWithMeta(s)).full,
      step: (s, index, actions) => sim.step(s, index, actions),
    }
    let steps = 0
    const counting: CfEngine = {
      ...engine,
      step: async (s, index, actions) => {
        steps++
        return engine.step(s, index, actions)
      },
    }
    const result = await evaluateCounterfactualClaim({
      at: "game-0001#0",
      intervention: { type: "action", actionCase: "playCard", definitionId: 999999 },
      prediction: { oppHpDelta: -1 },
    }, { side, resolvePoint: () => ({ state: state!, side }), engine: counting })
    expect(result.status).toBe("no-target")
    expect(steps).toBe(0)
  }, 180000)

  it("P0-8：allActions 含不可行前置项时显式传 slate=full 与对齐下标", async () => {
    const state = await reachFirstActionState(12345)
    expect(state).not.toBeNull()
    const side = state!.currentTurn as 0 | 1
    const valid = await getCachedLegalActions(state!)
    const target = valid.find((action) => action.type !== "declareEnd")
    expect(target).toBeDefined()
    const described = describeCfAction(target!)
    const invalidPrefix = { type: "playCard", validity: 1, card: { definition: { id: 999998 } } } as never
    const shiftedFull = [invalidPrefix, ...valid]
    const expectedIndex = shiftedFull.indexOf(target!)
    expect(expectedIndex).toBeGreaterThan(valid.indexOf(target!))

    const sim = new SimAdapter(getData(CURRENT_VERSION))
    const calls: Array<{ actionIndex: number; actions: readonly unknown[] }> = []
    const engine: CfEngine = {
      legalActions: (s) => sim.legalActions(s),
      allActions: async () => shiftedFull,
      step: async (s, actionIndex, actions) => {
        calls.push({ actionIndex, actions })
        return sim.step(s, actionIndex, actions)
      },
    }
    const result = await evaluateCounterfactualClaim({
      at: "game-0001#0",
      intervention: {
        type: "action",
        actionCase: described.description.type,
        definitionId: described.description.definitionId,
      },
      prediction: { killsActive: false },
    }, { side, resolvePoint: () => ({ state: state!, side }), engine })
    expect(calls).toHaveLength(1)
    expect(calls[0]!.actionIndex).toBe(expectedIndex)
    expect(calls[0]!.actions).toBe(shiftedFull)
    expect(["hit", "miss"]).toContain(result.status)
  }, 180000)
})
