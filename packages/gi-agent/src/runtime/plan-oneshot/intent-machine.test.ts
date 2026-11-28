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
 * intent-machine 单测（P1，设计 §4.1/§4.2 A–C/§4.3/§9.2 项 3）。
 *
 * 判据用最简标记条件（`field` 名进 truthy 集合即真）+ 与真实求值器同形的
 * 合取/析取回调（空 all = true、空 any = false），逐条覆盖：
 * - A) max → interrupt → success → fail 的顺序；interrupt 不受 min 闸；success 先于 fail；
 *   `horizon.min` **缺省 = 不闸**（success/fail 在第一个决策点即可触发；声明 min 才延迟）；
 * - B) 边 priority 降序、首个条件全真；无命中 = 停留（不报 stuck）；
 * - C) entry_priority 降序、首个 entry_when 全真；无匹配 = 无意图（≡ V1）；
 * - 退出 ⇒ 指针 null，且同决策点立即走 C（「退出即换轴」§4.3）；
 * - **per-entry 计数语义**（§4.1 定稿，P0 遗留项 ③）：re-entry 清零，不是累计。
 */

import { describe, expect, it } from "vitest"
import type { WhenConditionV1 } from "./game-plan-v1.js"
import type { AfterExhaustedV2, PlanIntentV2, ScriptStepV2 } from "./game-plan-v2.js"
import {
  buildIntentIndex,
  emptyIntentSlot,
  afterExhaustedModeOf,
  noteActionConsumed,
  noteScriptExhausted,
  resetIntentSlot,
  resolveScriptSteps,
  sortedIntentEdges,
  stepIntent,
  type IntentSlotState,
} from "./intent-machine.js"

const cond = (name: string): WhenConditionV1 => ({ field: name, op: "==", value: true }) as unknown as WhenConditionV1

/** 与真实求值器同形的回调：all = 合取（空 = 真）、any = 析取（空 = 假） */
function evaluator(truthy: readonly string[]) {
  const set = new Set(truthy)
  const nameOf = (c: WhenConditionV1): string => (c as unknown as { field: string }).field
  return {
    evalAll: (when: readonly WhenConditionV1[] | undefined) => (when ?? []).every((c) => set.has(nameOf(c))),
    evalAny: (when: readonly WhenConditionV1[] | undefined) => (when ?? []).some((c) => set.has(nameOf(c))),
  }
}

const intent = (over: Partial<PlanIntentV2> & { id: string }): PlanIntentV2 => ({
  entry_priority: 1,
  rules: [],
  ...over,
})

const index = (intents: PlanIntentV2[]) => buildIntentIndex(intents)!

describe("buildIntentIndex / sortedIntentEdges", () => {
  it("entry_priority 降序，平票保声明顺序；空/缺省 ⇒ null", () => {
    expect(buildIntentIndex(undefined)).toBeNull()
    expect(buildIntentIndex([])).toBeNull()
    const idx = buildIntentIndex([
      intent({ id: "a", entry_priority: 10 }),
      intent({ id: "b", entry_priority: 30 }),
      intent({ id: "c", entry_priority: 10 }),
    ])!
    expect(idx.entryOrder.map((i) => i.id)).toEqual(["b", "a", "c"])
  })

  it("出边 priority 降序，平票保声明顺序", () => {
    const edges = sortedIntentEdges(intent({
      id: "a",
      next: [
        { to: "x", priority: 5, condition: [] },
        { to: "y", priority: 9, condition: [] },
        { to: "z", priority: 5, condition: [] },
      ],
    }))
    expect(edges.map((e) => e.to)).toEqual(["y", "x", "z"])
  })
})

describe("A) 判定顺序与 horizon（§4.2/§4.3）", () => {
  const all = evaluator(["cap", "intr", "succ", "fail"])
  // entry_when 非恒真且本组求值器不给该标记 ⇒ A) 退出后 C) 不会把同一意图再拉回来
  // （否则 transition 会被同一决策点的 "entry" 覆盖——那是合法语义，见「退出即换轴」用例）
  const plan = intent({
    id: "a",
    entry_when: [cond("enterA")],
    horizon: { min: 3, max: 5 },
    interrupt_when: [cond("intr")],
    success_when: [cond("succ")],
    fail_when: [cond("fail")],
  })
  const idx = index([plan])

  it("max_actions_reached 最先（actions >= max，且不受 min 闸）", () => {
    const slot: IntentSlotState = { ...emptyIntentSlot(), currentIntentId: "a", actionsSinceEntry: 5 }
    const r = stepIntent({ index: idx, slot, ...all })
    expect(r.transition).toBe("max_actions_reached")
    expect(r.verdict).toEqual({ id: "a", verdict: "max_actions_reached" })
    expect(r.activeIntentId).toBeNull()
    expect(r.from).toBe("a")
    expect(slot.currentIntentId).toBeNull()
  })

  it("interrupt 先于 success/fail 且不被 min 闸住（actions < min 仍退出）", () => {
    const slot: IntentSlotState = { ...emptyIntentSlot(), currentIntentId: "a", actionsSinceEntry: 0 }
    const r = stepIntent({ index: idx, slot, ...all })
    expect(r.transition).toBe("interrupt_condition")
    expect(r.verdict).toEqual({ id: "a", verdict: "interrupt" })
  })

  it("success 先于 fail（胜平票给 success），受 min 闸", () => {
    const slot: IntentSlotState = { ...emptyIntentSlot(), currentIntentId: "a", actionsSinceEntry: 3 }
    const r = stepIntent({ index: idx, slot, ...evaluator(["succ", "fail"]) })
    expect(r.transition).toBe("success_condition")
    expect(r.verdict).toEqual({ id: "a", verdict: "success" })
  })

  it("min 闸未开时 success/fail 都不触发（同点继续走 B/C）", () => {
    const slot: IntentSlotState = { ...emptyIntentSlot(), currentIntentId: "a", actionsSinceEntry: 2 }
    const r = stepIntent({ index: idx, slot, ...evaluator(["succ", "fail"]) })
    expect(r.transition).toBeNull()
    expect(r.verdict).toBeNull()
    expect(r.activeIntentId).toBe("a")
  })

  it("fail 触发（success 假）", () => {
    const slot: IntentSlotState = { ...emptyIntentSlot(), currentIntentId: "a", actionsSinceEntry: 3 }
    const r = stepIntent({ index: idx, slot, ...evaluator(["fail"]) })
    expect(r.transition).toBe("fail_condition")
    expect(r.verdict).toEqual({ id: "a", verdict: "fail" })
  })

  it("horizon.min 缺省 = 不闸：success/fail 在第一个决策点（actionsSinceEntry = 0）即可触发", () => {
    const noMin = index([
      intent({ id: "s", entry_when: [cond("enterS")], success_when: [cond("succ")], fail_when: [cond("fail")] }),
    ])
    // 旧实现把「未声明 min」读成闸常闭 ⇒ success_when 变成死键；现按 §3.2「缺省 = 无闸」放行
    const succ = stepIntent({ index: noMin, slot: { ...emptyIntentSlot(), currentIntentId: "s" }, ...evaluator(["succ"]) })
    expect(succ.verdict).toEqual({ id: "s", verdict: "success" })
    expect(succ.transition).toBe("success_condition")
    expect(succ.from).toBe("s")
    expect(succ.activeIntentId).toBeNull()
    const fail = stepIntent({ index: noMin, slot: { ...emptyIntentSlot(), currentIntentId: "s" }, ...evaluator(["fail"]) })
    expect(fail.verdict).toEqual({ id: "s", verdict: "fail" })
    expect(fail.transition).toBe("fail_condition")
  })

  it("缺省 min 不放宽计数本身：未声明 max 且无判定 ⇒ 不因计数退出（只能由 edge/verdict 退出）", () => {
    const sticky = index([intent({ id: "s", entry_when: [cond("enterS")] })])
    const slot: IntentSlotState = { ...emptyIntentSlot(), currentIntentId: "s", actionsSinceEntry: 99 }
    const r = stepIntent({ index: sticky, slot, ...evaluator([]) })
    expect(r.transition).toBeNull()
    expect(r.verdict).toBeNull()
    expect(r.activeIntentId).toBe("s")
    expect(slot.actionsSinceEntry).toBe(99)
  })

  it("min = 0 与缺省同义（0 = 不闸），声明 min > 0 才延迟 success/fail", () => {
    const zero = index([intent({ id: "z", entry_when: [cond("e")], success_when: [cond("succ")], horizon: { min: 0 } })])
    const atZero = stepIntent({ index: zero, slot: { ...emptyIntentSlot(), currentIntentId: "z" }, ...evaluator(["succ"]) })
    expect(atZero.verdict).toEqual({ id: "z", verdict: "success" })
    const delayed = index([intent({ id: "d", entry_when: [cond("e")], success_when: [cond("succ")], horizon: { min: 1 } })])
    const held = stepIntent({ index: delayed, slot: { ...emptyIntentSlot(), currentIntentId: "d" }, ...evaluator(["succ"]) })
    expect(held.transition).toBeNull()
    expect(held.activeIntentId).toBe("d")
    const open = stepIntent({ index: delayed, slot: { ...emptyIntentSlot(), currentIntentId: "d", actionsSinceEntry: 1 }, ...evaluator(["succ"]) })
    expect(open.verdict).toEqual({ id: "d", verdict: "success" })
  })

  it("缺省 min 时判定仍先于边（A 先于 B）：success 命中的同一点不取边", () => {
    const idx2 = index([
      intent({
        id: "a",
        entry_when: [cond("enterA")],
        success_when: [cond("ok")],
        next: [{ to: "b", priority: 1, condition: [] }],
      }),
      intent({ id: "b", entry_when: [cond("enterB")] }),
    ])
    const r = stepIntent({ index: idx2, slot: { ...emptyIntentSlot(), currentIntentId: "a" }, ...evaluator(["ok"]) })
    expect(r.verdict).toEqual({ id: "a", verdict: "success" })
    expect(r.transition).toBe("success_condition")
    // 恒真边没有被求值：A 在 B) 之前已退出，C) 也无入口命中 ⇒ 指针为 null（不是 "b"）
    expect(r.activeIntentId).toBeNull()
  })

  it("max 与 interrupt 不受 min 缺省影响：max 优先、interrupt 先于 success/fail", () => {
    const noMin = index([
      intent({
        id: "m",
        entry_when: [cond("e")],
        horizon: { max: 2 },
        success_when: [cond("ok")],
        interrupt_when: [cond("intr")],
      }),
    ])
    // max 缺省 min：actions >= max 仍然硬退出
    const capped = stepIntent({ index: noMin, slot: { ...emptyIntentSlot(), currentIntentId: "m", actionsSinceEntry: 2 }, ...evaluator(["ok", "intr"]) })
    expect(capped.verdict).toEqual({ id: "m", verdict: "max_actions_reached" })
    // 0 动作时 interrupt 仍先于 success（且不看 min）
    const intr = stepIntent({ index: noMin, slot: { ...emptyIntentSlot(), currentIntentId: "m" }, ...evaluator(["ok", "intr"]) })
    expect(intr.verdict).toEqual({ id: "m", verdict: "interrupt" })
  })

  it("退出 ⇒ 指针 null，且同一决策点立即走 C（退出即换轴，§4.3）", () => {
    const idx2 = index([
      // A 的 entry_when 非恒真 ⇒ 退出后不会把自己拉回来（否则高优先级自入口会先命中）
      intent({ id: "a", entry_priority: 10, entry_when: [cond("enterA")], horizon: { max: 1 } }),
      intent({ id: "b", entry_priority: 5, entry_when: [cond("bEnter")] }),
    ])
    const slot: IntentSlotState = { ...emptyIntentSlot(), currentIntentId: "a", actionsSinceEntry: 1 }
    const r = stepIntent({ index: idx2, slot, ...evaluator(["bEnter"]) })
    expect(r.verdict).toEqual({ id: "a", verdict: "max_actions_reached" })
    expect(r.activeIntentId).toBe("b")
    expect(r.transition).toBe("entry")
    expect(r.from).toBeNull()
    expect(r.entryPriority).toBe(5)
  })
})

describe("B) 声明边（§4.2）", () => {
  const plan = intent({
    id: "a",
    entry_when: [cond("enterA")],
    rules: [],
    next: [
      { to: "lo", priority: 1, condition: [cond("loFire")] },
      { to: "hi", priority: 9, condition: [cond("hiFire")] },
      { to: "hiTaut", priority: 9, condition: [] },
    ],
  })
  const idx = index([plan, intent({ id: "lo" }), intent({ id: "hi" }), intent({ id: "hiTaut" })])

  it("priority 降序求值 + 恒真边优先（平票保声明顺序）", () => {
    const slot: IntentSlotState = { ...emptyIntentSlot(), currentIntentId: "a", actionsSinceEntry: 2 }
    const r = stepIntent({ index: idx, slot, ...evaluator([]) })
    expect(r.transition).toBe("edge")
    expect(r.activeIntentId).toBe("hiTaut")
    expect(r.from).toBe("a")
    expect(slot.actionsSinceEntry).toBe(0)
  })

  it("高优先级边条件为假 ⇒ 落到低优先级真边（无恒真边时）", () => {
    const noTaut = index([
      intent({
        id: "a",
        entry_when: [cond("enterA")],
        next: [
          { to: "lo", priority: 1, condition: [cond("loFire")] },
          { to: "hi", priority: 9, condition: [cond("hiFire")] },
        ],
      }),
      intent({ id: "lo" }),
      intent({ id: "hi" }),
    ])
    const slot: IntentSlotState = { ...emptyIntentSlot(), currentIntentId: "a", actionsSinceEntry: 1 }
    const r = stepIntent({ index: noTaut, slot, ...evaluator(["loFire"]) })
    expect(r.activeIntentId).toBe("lo")
    expect(r.transition).toBe("edge")
  })

  it("无命中 ⇒ 停留原意图（不报 stuck、不退出、transition null）", () => {
    const noEdge = index([intent({ id: "a", next: [{ to: "b", priority: 1, condition: [cond("never")] }] }), intent({ id: "b" })])
    const slot: IntentSlotState = { ...emptyIntentSlot(), currentIntentId: "a", actionsSinceEntry: 4 }
    const r = stepIntent({ index: noEdge, slot, ...evaluator([]) })
    expect(r.activeIntentId).toBe("a")
    expect(r.transition).toBeNull()
    expect(slot.actionsSinceEntry).toBe(4)
  })
})

describe("C) 多入口恢复（§4.2）", () => {
  it("entry_priority 降序、首个 entry_when 全真；无匹配 = 无意图（≡ V1）", () => {
    const idx = index([
      intent({ id: "low", entry_priority: 1, entry_when: [cond("x")] }),
      intent({ id: "high", entry_priority: 9, entry_when: [cond("x")] }),
    ])
    const slot = emptyIntentSlot()
    const r = stepIntent({ index: idx, slot, ...evaluator(["x"]) })
    expect(r.activeIntentId).toBe("high")
    expect(r.entryPriority).toBe(9)
    expect(r.transition).toBe("entry")

    // 条件全假且无恒真入口 ⇒ 保持无意图（决策全落全局链）
    const none = stepIntent({ index: idx, slot: emptyIntentSlot(), ...evaluator([]) })
    expect(none.activeIntentId).toBeNull()
    expect(none.transition).toBeNull()
    expect(none.verdict).toBeNull()
  })

  it("恒真入口（entry_when 省略/[]）恒可进入（低优先级者被遮蔽是校验 #4 的事）", () => {
    const idx = index([
      intent({ id: "taut", entry_priority: 5, entry_when: [] }),
      intent({ id: "cond", entry_priority: 9, entry_when: [cond("x")] }),
    ])
    const r = stepIntent({ index: idx, slot: emptyIntentSlot(), ...evaluator([]) })
    expect(r.activeIntentId).toBe("taut")
    expect(r.entryPriority).toBe(5)
  })

  it("无意图层（index = null）是恒等 no-op", () => {
    const slot = emptyIntentSlot()
    const r = stepIntent({ index: null, slot, evalAll: () => true, evalAny: () => true })
    expect(r.activeIntentId).toBeNull()
    expect(r.transition).toBeNull()
  })

  it("陈旧指针（id 不在计划里）自愈为无意图并重新仲裁", () => {
    const idx = index([intent({ id: "a", entry_priority: 1, entry_when: [] })])
    const slot: IntentSlotState = { ...emptyIntentSlot(), currentIntentId: "ghost", actionsSinceEntry: 7 }
    const r = stepIntent({ index: idx, slot, ...evaluator([]) })
    expect(r.activeIntentId).toBe("a")
    expect(r.transition).toBe("entry")
    expect(slot.actionsSinceEntry).toBe(0)
  })
})

describe("E) per-entry 动作计数（§4.1 定稿；re-entry 清零而非累计）", () => {
  it("仅在有活跃指针时 +1；resetIntentSlot 清零", () => {
    const slot = emptyIntentSlot()
    noteActionConsumed(slot)
    expect(slot.actionsSinceEntry).toBe(0)
    slot.currentIntentId = "a"
    noteActionConsumed(slot)
    noteActionConsumed(slot)
    expect(slot.actionsSinceEntry).toBe(2)
    resetIntentSlot(slot)
    expect(slot.actionsSinceEntry).toBe(0)
    expect(slot.currentIntentId).toBeNull()
  })

  it("合成序列：进入 A → 消费 2 → 判定退出 → 重新进入 A 时计数 = 0（per-entry）", () => {
    const idx = index([
      intent({ id: "A", entry_priority: 10, entry_when: [cond("enterA")], fail_when: [cond("failA")], horizon: { min: 2 } }),
      intent({ id: "B", entry_priority: 5, entry_when: [cond("enterB")] }),
    ])
    const slot = emptyIntentSlot()

    // 决策点 1：C) 进入 A（计数 0）
    let r = stepIntent({ index: idx, slot, ...evaluator(["enterA"]) })
    expect(r.activeIntentId).toBe("A")
    expect(slot.actionsSinceEntry).toBe(0)
    noteActionConsumed(slot) // 动作 1

    // 决策点 2：停留，计数 1
    r = stepIntent({ index: idx, slot, ...evaluator(["enterA"]) })
    expect(r.activeIntentId).toBe("A")
    expect(r.transition).toBeNull()
    expect(slot.actionsSinceEntry).toBe(1)
    noteActionConsumed(slot) // 动作 2

    // 决策点 3：min 闸开 + fail ⇒ 退出 A；同点 C) 重新进入 A ⇒ 计数必须清零（不是累计的 2）
    r = stepIntent({ index: idx, slot, ...evaluator(["enterA", "failA"]) })
    expect(r.verdict).toEqual({ id: "A", verdict: "fail" })
    expect(r.activeIntentId).toBe("A")
    expect(r.transition).toBe("entry")
    expect(slot.actionsSinceEntry).toBe(0)

    // 若为累计口径，此处会是 2；per-entry 下 max=… 的下一拍才可能因计数退出
    noteActionConsumed(slot)
    expect(slot.actionsSinceEntry).toBe(1)

    // 决策点 4：无 fail、无 enterA ⇒ 停留 A，绝不因「上一轮已消费 2 次」而 max/min 退出
    r = stepIntent({ index: idx, slot, ...evaluator([]) })
    expect(r.activeIntentId).toBe("A")
    expect(slot.actionsSinceEntry).toBe(1)

    // 决策点 5：enterA 假 enterB 真 —— A 无 verdict，故不换轴（停留语义）
    r = stepIntent({ index: idx, slot, ...evaluator(["enterB"]) })
    expect(r.activeIntentId).toBe("A")
  })
})

// ── 方案 B P1：脚本状态（IntentSlotState 两新字段 + resolveScriptSteps，§4.1/§4.2）──
describe("F) 脚本状态与 D 步解析（resolveScriptSteps）", () => {
  const scriptIntent = (steps: unknown[], over: Partial<PlanIntentV2> = {}): PlanIntentV2 => ({
    id: "a",
    entry_priority: 1,
    rules: [],
    script: { steps: steps as never },
    ...over,
  })
  const stepOf = (marker: string) => ({ checkpoint: [cond(marker)], then: { action_case: "declareEnd" }, reason: marker })

  it("emptyIntentSlot / resetIntentSlot 把两个新字段归零", () => {
    expect(emptyIntentSlot()).toEqual({ currentIntentId: null, actionsSinceEntry: 0, scriptStepIndex: 0, scriptAborted: false })
    const slot = { ...emptyIntentSlot(), currentIntentId: "a", actionsSinceEntry: 3, scriptStepIndex: 2, scriptAborted: true }
    resetIntentSlot(slot)
    expect(slot).toEqual({ currentIntentId: null, actionsSinceEntry: 0, scriptStepIndex: 0, scriptAborted: false })
  })

  it("checkpoint 省略/空 = 恒真 ⇒ 游标当前步；**通过即停不预扫后续步**", () => {
    const ev = evaluator(["s1", "s2"])
    const slot = emptyIntentSlot()
    // 首步无 checkpoint ⇒ 恒真；第 2 步也恒真，但不得被预扫（q 至多一个步）
    const r = resolveScriptSteps({
      intent: scriptIntent([{ then: { action_case: "declareEnd" }, reason: "无 checkpoint" }, stepOf("s2")]),
      slot,
      evalAll: ev.evalAll,
    })
    expect(r.step?.index).toBe(0)
    expect(r.events).toEqual([])
    expect(slot.scriptAborted).toBe(false)
  })

  it("游标推进：同一步反复问得到同一步；推进后轮到下一步", () => {
    const ev = evaluator(["s1", "s2"])
    const slot = emptyIntentSlot()
    const intent = scriptIntent([stepOf("s1"), stepOf("s2")])
    expect(resolveScriptSteps({ intent, slot, evalAll: ev.evalAll }).step?.index).toBe(0)
    // 未被消费时游标不动（D 步是纯读 + 只在 checkpoint 失败时写 scriptAborted）
    expect(slot.scriptStepIndex).toBe(0)
    slot.scriptStepIndex = 1
    expect(resolveScriptSteps({ intent, slot, evalAll: ev.evalAll }).step?.index).toBe(1)
  })

  it("checkpoint 不全真 ⇒ abort 语义（scriptAborted + checkpoint_fail/policy=abort）", () => {
    const ev = evaluator([])
    const slot = emptyIntentSlot()
    const intent = scriptIntent([stepOf("never")])
    const r = resolveScriptSteps({ intent, slot, evalAll: ev.evalAll })
    expect(r.step).toBeNull()
    expect(r.events).toEqual([{ step: 0, event: "checkpoint_fail", policy: "abort" }])
    expect(slot.scriptAborted).toBe(true)
    // 已作废 ⇒ 后续决策点报一次 abort 事件（游标冻结），不再评估 checkpoint
    const r2 = resolveScriptSteps({ intent, slot, evalAll: () => { throw new Error("must not evaluate") } })
    expect(r2).toEqual({ step: null, events: [{ step: 0, event: "abort" }] })
  })

  it("游标已到 steps.length（已耗尽）⇒ 无事件（不重复报 exhausted）", () => {
    const slot = { ...emptyIntentSlot(), scriptStepIndex: 2 }
    const intent = scriptIntent([stepOf("s1"), stepOf("s2")])
    expect(resolveScriptSteps({ intent, slot, evalAll: evaluator(["s1", "s2"]).evalAll }))
      .toEqual({ step: null, events: [] })
    // 越界（畸形游标）同样 no-op，不得抛
    const outOfRange = { ...emptyIntentSlot(), scriptStepIndex: 99 }
    expect(resolveScriptSteps({ intent, slot: outOfRange, evalAll: () => true }))
      .toEqual({ step: null, events: [] })
  })

  it("无脚本 / steps 非数组 / steps 空 / 步非对象 ⇒ 静默 no-op（validate 另行拒收）", () => {
    const ev = evaluator(["s1"])
    expect(resolveScriptSteps({ intent: null, slot: emptyIntentSlot(), evalAll: ev.evalAll })).toEqual({ step: null, events: [] })
    expect(resolveScriptSteps({ intent: intent({ id: "x" }), slot: emptyIntentSlot(), evalAll: ev.evalAll })).toEqual({ step: null, events: [] })
    for (const bad of ["nope", {}, [], [null]]) {
      const intent2 = { id: "x", entry_priority: 1, rules: [], script: { steps: bad } } as unknown as PlanIntentV2
      expect(resolveScriptSteps({ intent: intent2, slot: emptyIntentSlot(), evalAll: ev.evalAll })).toEqual({ step: null, events: [] })
    }
  })

  it("checkpoint 求值抛错 ⇒ 异常向上抛（由 plan-player-io 的 try 兜底为 fallback + note，绝不吞）", () => {
    const boom = { get field(): string { throw new Error("injected-checkpoint-boom") }, op: "==", value: true } as unknown as WhenConditionV1
    const intent = scriptIntent([{ checkpoint: [boom], then: { action_case: "declareEnd" }, reason: "炸" }])
    expect(() => resolveScriptSteps({ intent, slot: emptyIntentSlot(), evalAll: (when) => (when ?? []).every((c) => { void (c as unknown as { field: string }).field; return true }) }))
      .toThrow("injected-checkpoint-boom")
  })

  it("意图边界（进入 / 边 / 判定退出 / 陈旧自愈）一律把脚本进度归零", () => {
    const idx = index([
      intent({ id: "A", entry_priority: 10, entry_when: [cond("enterA")], fail_when: [cond("failA")], horizon: { min: 0 } }),
      intent({ id: "B", entry_priority: 5, entry_when: [cond("enterB")] }),
    ])
    // A) 判定退出 + 同点重进（点 1 直接进入）
    const slot = emptyIntentSlot()
    let r = stepIntent({ index: idx, slot, ...evaluator(["enterA"]) })
    expect(r.transition).toBe("entry")
    slot.scriptStepIndex = 3
    slot.scriptAborted = true
    r = stepIntent({ index: idx, slot, ...evaluator(["enterA", "failA"]) })
    expect(r.verdict).toEqual({ id: "A", verdict: "fail" })
    expect(slot.scriptStepIndex).toBe(0)
    expect(slot.scriptAborted).toBe(false)
    // B) 边转移同样归零
    const idxEdge = index([
      intent({ id: "A", entry_priority: 10, entry_when: [cond("enterA")], next: [{ to: "B", priority: 1, condition: [cond("toB")] }] }),
      intent({ id: "B", entry_priority: 5, entry_when: [cond("enterB")] }),
    ])
    const slot2 = { ...emptyIntentSlot(), currentIntentId: "A", scriptStepIndex: 2, scriptAborted: true }
    r = stepIntent({ index: idxEdge, slot: slot2, ...evaluator(["toB"]) })
    expect(r.transition).toBe("edge")
    expect(slot2.scriptStepIndex).toBe(0)
    expect(slot2.scriptAborted).toBe(false)
    // C) 陈旧指针自愈
    const slot3 = { ...emptyIntentSlot(), currentIntentId: "ghost", scriptStepIndex: 5, scriptAborted: true }
    r = stepIntent({ index: idxEdge, slot: slot3, ...evaluator(["enterB"]) })
    expect(r.transition).toBe("entry")
    expect(slot3.scriptStepIndex).toBe(0)
    expect(slot3.scriptAborted).toBe(false)
  })
})

// ── 方案 B P2：策略值全开（next-step / skip-step / fallback-to-rules）与 restart ──
describe("G) P2 策略值全路径（§3.3 表格 + §4.2 伪码）", () => {
  const step = (over: Partial<ScriptStepV2> = {}): ScriptStepV2 =>
    ({ then: { action_case: "declareEnd" }, reason: "一步", ...over })
  const intentOf = (steps: ScriptStepV2[], after?: AfterExhaustedV2): PlanIntentV2 => ({
    id: "a",
    entry_priority: 1,
    rules: [],
    script: { steps, ...(after !== undefined ? { after_exhausted: after } : {}) },
  })
  const run = (steps: ScriptStepV2[], truthy: string[], after?: AfterExhaustedV2, slotPatch: Partial<IntentSlotState> = {}) => {
    const slot = { ...emptyIntentSlot(), ...slotPatch }
    const ev = evaluator(truthy)
    return { r: resolveScriptSteps({ intent: intentOf(steps, after), slot, evalAll: ev.evalAll }), slot }
  }

  it("skip-step：checkpoint 假 ⇒ 记 checkpoint_fail(policy=skip-step) 并在**同一决策点**继续考察下一步", () => {
    // 步 0 的 checkpoint 假（skip-step）⇒ 步 1 被压入链头；游标**提交**到 1（§3.3 表格"游标前进 1"）
    const { r, slot } = run([
      step({ checkpoint: [cond("never")], on_checkpoint_fail: "skip-step" }),
      step({ checkpoint: [cond("s1")], id: "second" }),
    ], ["s1"])
    expect(r.events).toEqual([{ step: 0, event: "checkpoint_fail", policy: "skip-step" }])
    expect(r.step?.index).toBe(1)
    expect(r.step?.step).toMatchObject({ id: "second" })
    expect(slot.scriptStepIndex).toBe(1)
    expect(slot.scriptAborted).toBe(false)
  })

  it("skip-step 连续多步 ⇒ 事件序列逐个记录；尾部全 skip ⇒ D 步落 exhausted（落点③）", () => {
    const steps = [step({ checkpoint: [cond("never")], on_checkpoint_fail: "skip-step" }), step({ checkpoint: [cond("never")], on_checkpoint_fail: "skip-step" })]
    const { r, slot } = run(steps, [])
    expect(r.step).toBeNull()
    expect(r.events).toEqual([
      { step: 0, event: "checkpoint_fail", policy: "skip-step" },
      { step: 1, event: "checkpoint_fail", policy: "skip-step" },
      { step: 2, event: "exhausted" },
    ])
    expect(slot.scriptStepIndex).toBe(2)
  })

  it("fallback-to-rules：游标**不动**、不作废；下个决策点从同一步重试", () => {
    const steps = [step({ checkpoint: [cond("later")], on_checkpoint_fail: "fallback-to-rules" })]
    const a = run(steps, [])
    expect(a.r.events).toEqual([{ step: 0, event: "checkpoint_fail", policy: "fallback-to-rules" }])
    expect(a.r.step).toBeNull()
    expect(a.slot.scriptStepIndex).toBe(0)
    expect(a.slot.scriptAborted).toBe(false)
    // 条件后来成立 ⇒ 同一步照常被压入（证明"下个决策点再试"）
    const b = run(steps, ["later"])
    expect(b.r.step?.index).toBe(0)
    expect(b.r.events).toEqual([])
  })

  it("未知策略值 fail closed 同 abort（validate #18 硬拒收；运行期不抛）", () => {
    const { r, slot } = run([step({ checkpoint: [cond("never")], on_checkpoint_fail: "loop" as never })], [])
    expect(r.events).toEqual([{ step: 0, event: "checkpoint_fail", policy: "abort" }])
    expect(slot.scriptAborted).toBe(true)
  })

  it("after_exhausted = restart：尾部 skip 全走完 ⇒ 落 restart、游标归零（不是 steps.length）", () => {
    const steps = [step({ checkpoint: [cond("never")], on_checkpoint_fail: "skip-step" })]
    const { r, slot } = run(steps, [], "restart")
    expect(r.events).toEqual([
      { step: 0, event: "checkpoint_fail", policy: "skip-step" },
      { step: 1, event: "restart" },
    ])
    expect(slot.scriptStepIndex).toBe(0)
  })

  it("noteScriptExhausted：两个分支的游标与事件（exhausted 与 restart 互斥）", () => {
    const fallback = { ...emptyIntentSlot(), scriptStepIndex: 1 }
    expect(noteScriptExhausted(fallback, { steps: [step(), step()] })).toEqual({ step: 2, event: "exhausted" })
    expect(fallback.scriptStepIndex).toBe(2)
    const restart = { ...emptyIntentSlot(), scriptStepIndex: 1 }
    expect(noteScriptExhausted(restart, { steps: [step(), step()], after_exhausted: "restart" })).toEqual({ step: 2, event: "restart" })
    expect(restart.scriptStepIndex).toBe(0)
    // after_exhaustedModeOf：省略/非法值都读作 fallback-to-rules
    expect(afterExhaustedModeOf(undefined)).toBe("fallback-to-rules")
    expect(afterExhaustedModeOf({ steps: [] })).toBe("fallback-to-rules")
    expect(afterExhaustedModeOf({ steps: [], after_exhausted: "restart" })).toBe("restart")
    expect(afterExhaustedModeOf({ steps: [], after_exhausted: "loop" as never })).toBe("fallback-to-rules")
  })
})
