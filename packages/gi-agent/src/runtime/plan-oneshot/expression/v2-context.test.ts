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
 * V2 只读快照与双层隔离。
 *
 * 覆盖（设计文档 §9.4）：活跃 / 无活跃意图、未声明 script、缺少层上下文、portfolio
 * 双层隔离、快照只反映瞬时状态、求值前后 slot 完全不变。
 */

import { describe, expect, it } from "vitest"
import type { PlanFieldContext, PbViewState } from "../fields.js"
import type { PlanIntentV2 } from "../game-plan-v2.js"
import type { IntentSlotState } from "../intent-machine.js"
import { createPlanExprContext, createPlayerFieldView } from "./adapters.js"
import { evaluatePlanExpr } from "./evaluate.js"
import {
  activeIntentOf,
  createIntentExprSnapshot,
  createIntentExprSnapshots,
  isPlanExprLayerKey,
} from "./v2-context.js"
import type { PlanExprNode } from "./types.js"

const SCRIPT_INTENT: PlanIntentV2 = {
  id: "burst",
  entry_priority: 10,
  rules: [],
  script: { steps: [{ then: { action_case: "declareEnd" }, reason: "stub" }] },
}

const PLAIN_INTENT: PlanIntentV2 = { id: "poke", entry_priority: 5, rules: [] }

function slotOf(overrides: Partial<IntentSlotState> = {}): IntentSlotState {
  return { currentIntentId: "burst", actionsSinceEntry: 2, scriptStepIndex: 1, scriptAborted: false, ...overrides }
}

function fieldContextOf(): PlanFieldContext {
  const state = {
    roundNumber: 2,
    currentTurn: 0,
    player: [
      { activeCharacterId: -1, character: [], dice: [], handCard: [], summon: [], support: [], declaredEnd: false },
      { character: [], dice: [], handCard: [], summon: [], support: [], declaredEnd: false },
    ],
  } as unknown as PbViewState
  return { state, side: 0, phaseId: "action", actionsTakenThisTurn: 0, gameData: {} as PlanFieldContext["gameData"] }
}

describe("v2-context: 快照构造", () => {
  it("显式层 + slot 副本 + 活跃意图声明", () => {
    const slot = slotOf()
    const snapshot = createIntentExprSnapshot({ layer: "general", slot, intents: [SCRIPT_INTENT, PLAIN_INTENT] })
    expect(snapshot).toBeDefined()
    expect(snapshot?.layer).toBe("general")
    expect(snapshot?.slot).toEqual(slot)
    expect(snapshot?.slot).not.toBe(slot) // 冻结副本，不是同一个对象
    // activeIntent 是**最小投影**（{id, hasScript}），不是计划对象本身：
    // 既不需要深拷贝整棵计划，也不把可变对象交给求值器
    expect(snapshot?.activeIntent).toEqual({ id: "burst", hasScript: true })
    expect(Object.isFrozen(snapshot?.activeIntent)).toBe(true)
  })

  it("三种层键：general / single:<label> / 旧单树空串", () => {
    for (const layer of ["general", "single:main", ""] as const) {
      expect(createIntentExprSnapshot({ layer, slot: slotOf(), intents: [SCRIPT_INTENT] })?.layer).toBe(layer)
    }
    expect(isPlanExprLayerKey("general")).toBe(true)
    expect(isPlanExprLayerKey("")).toBe(true)
    expect(isPlanExprLayerKey("single:main")).toBe(true)
    expect(isPlanExprLayerKey("single:")).toBe(false)
    expect(isPlanExprLayerKey("portfolio")).toBe(false)
    expect(isPlanExprLayerKey("single")).toBe(false)
    // 非法层 ⇒ 造不出快照（不猜）
    expect(createIntentExprSnapshot({ layer: "portfolio" as never, slot: slotOf(), intents: [SCRIPT_INTENT] })).toBeUndefined()
  })

  it("空 intents / 空数组 ⇒ undefined（意图节点如实不可读）", () => {
    expect(createIntentExprSnapshot({ layer: "general", slot: slotOf() })).toBeUndefined()
    expect(createIntentExprSnapshot({ layer: "general", slot: slotOf(), intents: [] })).toBeUndefined()
    expect(createIntentExprSnapshot({ layer: "general", slot: slotOf(), intents: null })).toBeUndefined()
  })

  it("畸形 slot ⇒ undefined（不抛异常、不补默认值）", () => {
    expect(createIntentExprSnapshot({ layer: "general", slot: null as never, intents: [SCRIPT_INTENT] })).toBeUndefined()
    expect(
      createIntentExprSnapshot({ layer: "general", slot: { currentIntentId: 5 } as never, intents: [SCRIPT_INTENT] }),
    ).toBeUndefined()
    expect(
      createIntentExprSnapshot({ layer: "general", slot: slotOf({ actionsSinceEntry: Number.NaN }), intents: [SCRIPT_INTENT] }),
    ).toBeUndefined()
  })

  it("activeIntent 显式给出时以调用方为准（回放 / 边界 sidecar），投影同样只含 id/hasScript", () => {
    const snapshot = createIntentExprSnapshot({
      layer: "general",
      slot: slotOf({ currentIntentId: "gone" }),
      intents: [SCRIPT_INTENT],
      activeIntent: PLAIN_INTENT,
    })
    // PLAIN_INTENT 没有 script ⇒ hasScript=false（只看声明，不推断跑没跑过）
    expect(snapshot?.activeIntent).toEqual({ id: "poke", hasScript: false })
    expect(Object.isFrozen(snapshot?.activeIntent)).toBe(true)
  })

  it("投影不携带计划本体：原计划不被冻结、不被改写，事后改动也不影响快照", () => {
    const plan: PlanIntentV2 = {
      id: "burst",
      entry_priority: 10,
      rules: [{ priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "stub" }],
      script: { steps: [{ then: { action_case: "declareEnd" }, reason: "stub" }, { then: { action_case: "declareEnd" }, reason: "stub2" }], after_exhausted: "restart" },
    }
    const snapshot = createIntentExprSnapshot({ layer: "general", slot: slotOf(), intents: [plan] })
    const active = snapshot?.activeIntent
    expect(active).toEqual({ id: "burst", hasScript: true })
    if (active === null || active === undefined) throw new Error("expected active intent")
    // 投影只有两个键：既没有 script/rules 引用，也没有"曾进入/曾完成"一类推导字段
    expect(Object.keys(active).sort()).toEqual(["hasScript", "id"])
    expect("script" in (active as object)).toBe(false)
    // 原计划完全没被冻结、也没被改写（快照构造对计划零副作用）
    expect(Object.isFrozen(plan)).toBe(false)
    expect(Object.isFrozen(plan.script)).toBe(false)
    expect(Object.isFrozen(plan.script?.steps)).toBe(false)
    expect(plan.script?.steps).toHaveLength(2)
    // 事后改原计划：快照不受影响（它只存了两个标量事实）
    plan.script?.steps.push({ then: { action_case: "declareEnd" }, reason: "late" })
    ;(plan.script as { after_exhausted: string }).after_exhausted = "fallback-to-rules"
    plan.id = "mutated"
    expect(snapshot?.activeIntent).toEqual({ id: "burst", hasScript: true })
  })

  it("快照冻结：slot 不可写，且没有「曾进入/曾完成」一类推导字段", () => {
    const snapshot = createIntentExprSnapshot({ layer: "general", slot: slotOf(), intents: [SCRIPT_INTENT] })
    expect(snapshot).toBeDefined()
    if (snapshot === undefined) return
    expect(Object.isFrozen(snapshot)).toBe(true)
    expect(Object.isFrozen(snapshot.slot)).toBe(true)
    expect(() => {
      ;(snapshot.slot as { actionsSinceEntry: number }).actionsSinceEntry = 99
    }).toThrow()
    // 只反映瞬时状态：键面就是三个字段
    expect(Object.keys(snapshot).sort()).toEqual(["activeIntent", "layer", "slot"])
    expect(Object.keys(snapshot.slot).sort()).toEqual(["actionsSinceEntry", "currentIntentId", "scriptAborted", "scriptStepIndex"])
  })

  it("activeIntentOf 不修改 slot，也不自愈陈旧指针", () => {
    const slot = slotOf({ currentIntentId: "missing" })
    const copy = { ...slot }
    expect(activeIntentOf([SCRIPT_INTENT], slot.currentIntentId)).toBeNull()
    expect(slot).toEqual(copy)
    expect(activeIntentOf([SCRIPT_INTENT], null)).toBeNull()
    expect(activeIntentOf(undefined, "burst")).toBeNull()
  })

  it("portfolio 双层：两层各造一份，重复层 / 任一不可读则整体 undefined", () => {
    const snapshots = createIntentExprSnapshots([
      { layer: "general", slot: slotOf(), intents: [SCRIPT_INTENT] },
      { layer: "single:main", slot: slotOf({ currentIntentId: "poke" }), intents: [SCRIPT_INTENT, PLAIN_INTENT] },
    ])
    expect(snapshots).toBeDefined()
    // 冻结数组（不是可变 Map）：只能遍历/查找，不能增删条目
    expect(Object.isFrozen(snapshots)).toBe(true)
    expect(Array.isArray(snapshots)).toBe(true)
    expect(snapshots?.map((snapshot) => snapshot.layer)).toEqual(["general", "single:main"])
    expect(snapshots?.[0]?.slot.currentIntentId).toBe("burst")
    expect(snapshots?.[1]?.slot.currentIntentId).toBe("poke")
    // 重复层 ⇒ undefined
    expect(
      createIntentExprSnapshots([
        { layer: "general", slot: slotOf(), intents: [SCRIPT_INTENT] },
        { layer: "general", slot: slotOf(), intents: [SCRIPT_INTENT] },
      ]),
    ).toBeUndefined()
    // 任一层不可读 ⇒ 整体 undefined（不给半层读数）
    expect(
      createIntentExprSnapshots([
        { layer: "general", slot: slotOf(), intents: [SCRIPT_INTENT] },
        { layer: "single:main", slot: slotOf() },
      ]),
    ).toBeUndefined()
    expect(createIntentExprSnapshots([])).toBeUndefined()
  })
})

describe("v2-context: 求值前后 slot 不变与双层隔离", () => {
  const intentNode: PlanExprNode = { kind: "intent", path: "actionsSinceEntry" }
  const intentIsNode: PlanExprNode = { kind: "intent-is", intentId: "burst" }

  it("求值不改变 slot 的四个字段", () => {
    const slot = slotOf()
    const before = { ...slot }
    const snapshot = createIntentExprSnapshot({ layer: "general", slot, intents: [SCRIPT_INTENT, PLAIN_INTENT] })
    const ctx = createPlanExprContext({
      fieldView: createPlayerFieldView(fieldContextOf()),
      intent: snapshot,
      intentLayer: "general",
    })
    for (const node of [intentNode, intentIsNode, { kind: "intent", path: "scriptStepIndex" } as PlanExprNode]) {
      evaluatePlanExpr(node, ctx)
    }
    expect(slot).toEqual(before)
    expect(slot.currentIntentId).toBe("burst")
    expect(slot.actionsSinceEntry).toBe(2)
    expect(slot.scriptStepIndex).toBe(1)
    expect(slot.scriptAborted).toBe(false)
    // 快照本身在求值后也不变
    expect(snapshot?.slot).toEqual(before)
  })

  it("双层隔离：同一表达式在两层各读各自 slot，不互相回退", () => {
    const general = createIntentExprSnapshot({
      layer: "general",
      slot: slotOf({ currentIntentId: "burst", actionsSinceEntry: 3 }),
      intents: [SCRIPT_INTENT, PLAIN_INTENT],
    })
    const single = createIntentExprSnapshot({
      layer: "single:main",
      slot: slotOf({ currentIntentId: "poke", actionsSinceEntry: 0 }),
      intents: [SCRIPT_INTENT, PLAIN_INTENT],
    })
    const generalCtx = createPlanExprContext({ perspective: "player", intent: general, intentLayer: "general" })
    const singleCtx = createPlanExprContext({ perspective: "player", intent: single, intentLayer: "single:main" })
    expect(evaluatePlanExpr(intentNode, generalCtx)).toMatchObject({ status: "ok", value: 3 })
    expect(evaluatePlanExpr(intentNode, singleCtx)).toMatchObject({ status: "ok", value: 0 })
    expect(evaluatePlanExpr(intentIsNode, generalCtx)).toMatchObject({ status: "ok", value: true })
    expect(evaluatePlanExpr(intentIsNode, singleCtx)).toMatchObject({ status: "ok", value: false })
    // 单层上下文若声明了 general 层却拿着 single 快照 ⇒ 不可读（不静默读另一层）
    const mismatched = createPlanExprContext({ perspective: "player", intent: single, intentLayer: "general" })
    expect(evaluatePlanExpr(intentNode, mismatched)).toMatchObject({
      status: "unavailable",
      reason: "intent-context-unavailable",
    })
  })

  it("瞬时状态：active=false 且脚本游标停在已耗尽处，不反推曾进入/曾完成", () => {
    // 意图在回合中段已退出：slot 只剩空指针（脚本游标仍是"曾是 burst"的遗留值）
    const exited = slotOf({ currentIntentId: null, actionsSinceEntry: 0, scriptStepIndex: 1 })
    const snapshot = createIntentExprSnapshot({
      layer: "general",
      slot: exited,
      intents: [SCRIPT_INTENT, PLAIN_INTENT],
      // 边界 sidecar 保存的"当时活跃声明"不能凭空造出来 ⇒ 指针为 null 时声明也必须为 null
      activeIntent: null,
    })
    const ctx = createPlanExprContext({ perspective: "player", intent: snapshot, intentLayer: "general" })
    expect(snapshot?.activeIntent).toBeNull()
    expect(evaluatePlanExpr({ kind: "intent", path: "active" }, ctx)).toMatchObject({ status: "ok", value: false })
    expect(evaluatePlanExpr({ kind: "intent-is", intentId: "burst" }, ctx)).toMatchObject({ status: "ok", value: false })
    expect(evaluatePlanExpr({ kind: "intent", path: "scriptStepIndex" }, ctx)).toMatchObject({
      status: "unavailable",
      reason: "intent-inactive",
    })
    // 快照里没有任何"曾活跃 / 曾完成"的记录键
    expect(Object.keys(snapshot ?? {}).some((key) => /ever|entered|completed|finished/i.test(key))).toBe(false)
  })

  it("no_valid_action / after_exhausted=restart 边界：求值只读快照，不推进游标", () => {
    // after_exhausted=restart 落地后的游标 = 0；no_valid_action 不消费动作 ⇒ actionsSinceEntry 不变
    const restartSlot = slotOf({ actionsSinceEntry: 4, scriptStepIndex: 0, scriptAborted: false })
    const abortedSlot = slotOf({ actionsSinceEntry: 4, scriptStepIndex: 3, scriptAborted: true })
    for (const slot of [restartSlot, abortedSlot]) {
      const before = { ...slot }
      const snapshot = createIntentExprSnapshot({ layer: "general", slot, intents: [SCRIPT_INTENT] })
      const ctx = createPlanExprContext({ perspective: "player", intent: snapshot, intentLayer: "general" })
      expect(evaluatePlanExpr({ kind: "intent", path: "scriptStepIndex" }, ctx)).toMatchObject({
        status: "ok",
        value: before.scriptStepIndex,
      })
      expect(evaluatePlanExpr({ kind: "intent", path: "scriptAborted" }, ctx)).toMatchObject({
        status: "ok",
        value: before.scriptAborted,
      })
      expect(slot).toEqual(before)
    }
  })
})
