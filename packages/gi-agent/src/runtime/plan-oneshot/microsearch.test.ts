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
 * D3 1-ply 布尔微搜索单测：可执行/不可执行、触发窗口、副作用（状态不变 + 只步进一次）、
 * 调用方谓词覆盖、批量掩码与确定性；并钉住"不可执行不抛异常"的契约。
 */

import { describe, expect, it } from "vitest"
import { createHash } from "node:crypto"
import {
  CURRENT_VERSION,
  Game,
  exposeState,
  serializeGameStateLog,
  type DeckConfig,
  type GameState,
} from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { ActionValidity } from "@gi-tcg/typings"
import { DEFAULT_ASSETS_MANAGER } from "../../../../assets-manager/src/index"
import { createSeededInitialState } from "../../sandbox/seeded-game.js"
import { SimAdapter } from "../adapters/sim-adapter.js"
import {
  getCachedLegalActions,
  getCachedLegalActionsWithMeta,
} from "../adapters/legal-actions-cache.js"
import type { CfEngine } from "./cf-simulate.js"
import {
  MICROSEARCH_GUARDS,
  isMicrosearchSatisfiable,
  microsearchReadingOf,
  microsearchSatisfiableMask,
} from "./microsearch.js"

const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

function stubIo() {
  return {
    notify: () => {},
    rpc: async (request: { request?: { $case?: string; value?: unknown } }) => {
      const method = request.request?.$case
      const resp = (m: string, v: Record<string, unknown>) => ({ response: { $case: m as never, value: v as never } })
      if (method === "chooseActive") {
        const c = (request.request?.value as { candidateIds?: number[] })?.candidateIds ?? []
        return resp("chooseActive", { activeCharacterId: c[0] ?? 0 })
      }
      if (method === "selectCard") {
        const c = (request.request?.value as { candidateDefinitionIds?: number[] })?.candidateDefinitionIds ?? []
        return resp("selectCard", { selectedDefinitionId: c[0] ?? 0 })
      }
      if (method === "rerollDice") return resp("rerollDice", { diceToReroll: [] })
      if (method === "switchHands") return resp("switchHands", { removedHandIds: [] })
      return resp("action", { chosenActionIndex: 0, usedDice: [] })
    },
  } as never
}

async function reachFirstActionState(): Promise<GameState> {
  const data = getData(CURRENT_VERSION)
  const deck0 = DEFAULT_ASSETS_MANAGER.decode(DECK0) as DeckConfig
  const deck1 = DEFAULT_ASSETS_MANAGER.decode(DECK1) as DeckConfig
  const initial = createSeededInitialState({
    data,
    decks: [deck0, deck1] as [DeckConfig, DeckConfig],
    rawSeed: 12345,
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
  if (captured === null) throw new Error("fixture: 没能到达 action 阶段")
  return captured
}

function signature(state: GameState): string {
  return createHash("sha1").update(JSON.stringify(serializeGameStateLog([{ state, canResume: true }]))).digest("hex")
}

function engineOf(sim: SimAdapter): CfEngine {
  return {
    legalActions: (state) => sim.legalActions(state),
    allActions: async (state) => (await getCachedLegalActionsWithMeta(state)).full,
    step: (state, actionIndex, actions) => sim.step(state, actionIndex, actions),
  }
}

describe("D3 布尔谓词：可执行 + 触发窗口", () => {
  it("有效技能（有可观测产出）⇒ true，且只步进一次、输入状态逐字节不变", async () => {
    const state = await reachFirstActionState()
    const side = state.currentTurn as 0 | 1
    const valid = await getCachedLegalActions(state)
    const skillIndex = valid.findIndex((action) => action.type === "useSkill")
    expect(skillIndex).toBeGreaterThanOrEqual(0)
    const sim = new SimAdapter(getData(CURRENT_VERSION))
    const base = engineOf(sim)
    let steps = 0
    const counting: CfEngine = {
      ...base,
      step: (s, index, actions) => {
        steps += 1
        return base.step(s, index, actions)
      },
    }
    const before = signature(state)
    const satisfiable = await isMicrosearchSatisfiable({
      state, side, candidate: { kind: "actionIndex", actionIndex: skillIndex }, engine: counting,
    })
    expect(satisfiable).toBe(true)
    expect(steps).toBe(1)
    // 副作用：输入 state 未被修改（引擎 immer 分叉）
    expect(signature(state)).toBe(before)
  }, 180000)

  it("可执行但无产出（declareEnd）⇒ false + reason no-trigger（A 类「打了也白打」的机械答案）", async () => {
    const state = await reachFirstActionState()
    const side = state.currentTurn as 0 | 1
    const valid = await getCachedLegalActions(state)
    const endIndex = valid.findIndex((action) => action.type === "declareEnd")
    expect(endIndex).toBeGreaterThanOrEqual(0)
    const reading = await microsearchReadingOf({
      state, side,
      candidate: { kind: "actionIndex", actionIndex: endIndex },
      engine: engineOf(new SimAdapter(getData(CURRENT_VERSION))),
    })
    expect(reading.executable).toBe(true)
    expect(reading.triggerSatisfied).toBe(false)
    expect(reading.satisfiable).toBe(false)
    expect(reading.reason).toBe("no-trigger")
  }, 180000)

  it("候选不在候选集里 ⇒ false + no-target，且不调用 step", async () => {
    const state = await reachFirstActionState()
    const side = state.currentTurn as 0 | 1
    const base = engineOf(new SimAdapter(getData(CURRENT_VERSION)))
    let steps = 0
    const counting: CfEngine = { ...base, step: (s, i, a) => { steps += 1; return base.step(s, i, a) } }
    const reading = await microsearchReadingOf({
      state, side, candidate: { kind: "actionIndex", actionIndex: 9999 }, engine: counting,
    })
    expect(reading.satisfiable).toBe(false)
    expect(reading.reason).toBe("no-target")
    expect(steps).toBe(0)
  }, 180000)

  it("完整动作表里 validity≠VALID 的条目 ⇒ false + invalid + 带出 validity（显式检验「本来就不可执行」）", async () => {
    const state = await reachFirstActionState()
    const side = state.currentTurn as 0 | 1
    const { full } = await getCachedLegalActionsWithMeta(state)
    const invalidIndex = full.findIndex((action) => action.validity !== ActionValidity.VALID)
    expect(invalidIndex).toBeGreaterThanOrEqual(0)
    const reading = await microsearchReadingOf({
      state, side,
      candidate: { kind: "actionIndex", actionIndex: invalidIndex, slate: "full" },
      engine: engineOf(new SimAdapter(getData(CURRENT_VERSION))),
    })
    expect(reading.satisfiable).toBe(false)
    expect(reading.executable).toBe(false)
    expect(reading.reason).toBe("invalid")
    expect(reading.validity).toBe(full[invalidIndex]!.validity)
  }, 180000)

  it("step 抛错 ⇒ false + step-threw（不向调用方抛异常）", async () => {
    const state = await reachFirstActionState()
    const side = state.currentTurn as 0 | 1
    const valid = await getCachedLegalActions(state)
    const skillIndex = valid.findIndex((action) => action.type === "useSkill")
    const base = engineOf(new SimAdapter(getData(CURRENT_VERSION)))
    const throwing: CfEngine = {
      ...base,
      step: async () => { throw new Error("slate stale (fixture)") },
    }
    const reading = await microsearchReadingOf({
      state, side, candidate: { kind: "actionIndex", actionIndex: skillIndex }, engine: throwing,
    })
    expect(reading.satisfiable).toBe(false)
    expect(reading.reason).toBe("step-threw")
    expect(reading.error).toContain("slate stale")
  }, 180000)

  it("调用方触发谓词可覆盖缺省判据（谓词为准，不被产出掩盖）", async () => {
    const state = await reachFirstActionState()
    const side = state.currentTurn as 0 | 1
    const valid = await getCachedLegalActions(state)
    const skillIndex = valid.findIndex((action) => action.type === "useSkill")
    const engine = engineOf(new SimAdapter(getData(CURRENT_VERSION)))
    expect(await isMicrosearchSatisfiable({
      state, side, candidate: { kind: "actionIndex", actionIndex: skillIndex }, engine,
      triggerSatisfiedBy: () => false,
    })).toBe(false)
    expect(await isMicrosearchSatisfiable({
      state, side, candidate: { kind: "actionIndex", actionIndex: skillIndex }, engine,
      triggerSatisfiedBy: (context) => context.mutations.length > 0,
    })).toBe(true)
  }, 180000)
})

describe("D3 契约面：布尔掩码 + 确定性 + 非估值", () => {
  it("批量掩码：逐个布尔、顺序与候选一致、不做选择或排序", async () => {
    const state = await reachFirstActionState()
    const side = state.currentTurn as 0 | 1
    const valid = await getCachedLegalActions(state)
    const endIndex = valid.findIndex((action) => action.type === "declareEnd")
    const skillIndex = valid.findIndex((action) => action.type === "useSkill")
    const mask = await microsearchSatisfiableMask({
      state, side,
      engine: engineOf(new SimAdapter(getData(CURRENT_VERSION))),
      candidates: [
        { kind: "actionIndex", actionIndex: 9999 },
        { kind: "actionIndex", actionIndex: endIndex },
        { kind: "actionIndex", actionIndex: skillIndex },
      ],
    })
    expect(mask).toHaveLength(3)
    expect(mask[0]).toBe(false)
    expect(mask[1]).toBe(false)
    // 全为布尔（无分数、无排序）
    expect(mask.every((value) => typeof value === "boolean")).toBe(true)
  }, 180000)

  it("确定性：同 (state, 候选) 两次调用同结果", async () => {
    const state = await reachFirstActionState()
    const side = state.currentTurn as 0 | 1
    const valid = await getCachedLegalActions(state)
    const skillIndex = valid.findIndex((action) => action.type === "useSkill")
    const engine = engineOf(new SimAdapter(getData(CURRENT_VERSION)))
    const candidate = { kind: "actionIndex" as const, actionIndex: skillIndex }
    const first = await microsearchReadingOf({ state, side, candidate, engine })
    const second = await microsearchReadingOf({ state, side, candidate, engine })
    expect(first.satisfiable).toBe(second.satisfiable)
    expect(first.mutationCount).toBe(second.mutationCount)
  }, 180000)

  it("护栏点名「不估值 / 不 ISMCTS / 不接叶值 / D3 ≠ B7a」", () => {
    const guards = MICROSEARCH_GUARDS.join("\n")
    expect(guards).toContain("布尔谓词")
    expect(guards).toContain("1-ply")
    expect(guards).toContain("ISMCTS")
    expect(guards).toContain("B7a")
    expect(guards).toContain("输入 state 逐字节不变")
  })
})
