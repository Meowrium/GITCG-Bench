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
 * spend-gate 单测（spend-planner P1）：五条触发的正反例、`method` 覆盖面纪律、
 * 逐条独立开关、缺省（只开 `zero_value_choice`）、键序、配置解析的缺省与覆盖。
 *
 * 纯函数测试：无引擎、无网络、无 IO。
 */

import { describe, expect, it } from "vitest"
import {
  DEFAULT_SPEND_GATE_TRIGGERS,
  DEFAULT_SPEND_HAND_FLOOR,
  DEFAULT_SPEND_KILL_BONUS,
  DEFAULT_SPEND_LATE_PLAY_PENALTY,
  DEFAULT_SPEND_MAX_TUNINGS,
  DEFAULT_SPEND_TUNING_HAND_PENALTY,
  resolveSpendGateConfig,
  shouldTriggerSpend,
  type SpendGateInput,
  type SpendGateTriggers,
} from "./spend-gate.js"
import {
  DEFAULT_SPEND_CONFIG,
} from "./spend-planner.js"

const base = (over: Partial<SpendGateInput> = {}): SpendGateInput => ({
  method: "action",
  treeCase: "useSkill",
  bestPayableValue: 0,
  tuningsUnlock: false,
  treeFallback: false,
  dominated: false,
  ...over,
})

/** 只打开指定若干条，其余全关（用于逐条独立验证） */
const only = (...keys: (keyof SpendGateTriggers)[]): SpendGateTriggers => {
  const t: SpendGateTriggers = {
    zero_value_choice: false,
    unreachable_high_value: false,
    tuning_unjustified: false,
    tree_fallback: false,
    dominance: false,
  }
  for (const k of keys) t[k] = true
  return t
}

const ALL_ON: SpendGateTriggers = {
  zero_value_choice: true,
  unreachable_high_value: true,
  tuning_unjustified: true,
  tree_fallback: true,
  dominance: true,
}

describe("shouldTriggerSpend：五条触发", () => {
  it("① zero_value_choice：树选 declareEnd/elementalTuning 且 V* > 0 ⇒ 触发（V* == 0 或非收尾动作 ⇒ 不触发）", () => {
    expect(shouldTriggerSpend(base({ treeCase: "declareEnd", bestPayableValue: 3 }))).toEqual({ fire: true, reasons: ["zero_value_choice"] })
    expect(shouldTriggerSpend(base({ treeCase: "elementalTuning", bestPayableValue: 1 }))).toEqual({ fire: true, reasons: ["zero_value_choice"] })
    expect(shouldTriggerSpend(base({ treeCase: "declareEnd", bestPayableValue: 0 }))).toEqual({ fire: false, reasons: [] })
    expect(shouldTriggerSpend(base({ treeCase: "useSkill", bestPayableValue: 3 }))).toEqual({ fire: false, reasons: [] })
  })

  it("② unreachable_high_value：declareEnd + V* == 0 + 可解锁 ⇒ 触发；任一条不满足 ⇒ 不触发", () => {
    const on = only("unreachable_high_value")
    expect(shouldTriggerSpend(base({ treeCase: "declareEnd", bestPayableValue: 0, tuningsUnlock: true }), on))
      .toEqual({ fire: true, reasons: ["unreachable_high_value"] })
    // 解锁不了 ⇒ 不触发
    expect(shouldTriggerSpend(base({ treeCase: "declareEnd", bestPayableValue: 0, tuningsUnlock: false }), on))
      .toEqual({ fire: false, reasons: [] })
    // 非 declareEnd ⇒ 不触发
    expect(shouldTriggerSpend(base({ treeCase: "elementalTuning", bestPayableValue: 0, tuningsUnlock: true }), on))
      .toEqual({ fire: false, reasons: [] })
    // V* > 0 ⇒ 属于 ① 的面，不触发本条
    expect(shouldTriggerSpend(base({ treeCase: "declareEnd", bestPayableValue: 2, tuningsUnlock: true }), on))
      .toEqual({ fire: false, reasons: [] })
  })

  it("③ tuning_unjustified：elementalTuning + V* == 0 + 任何 k ≤ K 都解锁不了 ⇒ 触发", () => {
    const on = only("tuning_unjustified")
    expect(shouldTriggerSpend(base({ treeCase: "elementalTuning", bestPayableValue: 0, tuningsUnlock: false }), on))
      .toEqual({ fire: true, reasons: ["tuning_unjustified"] })
    // 能解锁 ⇒ 是有收益的调和，不触发
    expect(shouldTriggerSpend(base({ treeCase: "elementalTuning", bestPayableValue: 0, tuningsUnlock: true }), on))
      .toEqual({ fire: false, reasons: [] })
    // 非 elementalTuning ⇒ 不触发
    expect(shouldTriggerSpend(base({ treeCase: "declareEnd", bestPayableValue: 0, tuningsUnlock: false }), on))
      .toEqual({ fire: false, reasons: [] })
    // V* > 0 ⇒ 属于 ① 的面，不触发本条
    expect(shouldTriggerSpend(base({ treeCase: "elementalTuning", bestPayableValue: 4, tuningsUnlock: false }), on))
      .toEqual({ fire: false, reasons: [] })
  })

  it("④ tree_fallback：规则链全未命中 ⇒ 触发（路线 A 证伪面，接口位保留）", () => {
    const on = only("tree_fallback")
    expect(shouldTriggerSpend(base({ treeFallback: true }), on)).toEqual({ fire: true, reasons: ["tree_fallback"] })
    expect(shouldTriggerSpend(base({ treeFallback: false }), on)).toEqual({ fire: false, reasons: [] })
  })

  it("⑤ dominance：树选动作被严格占优 ⇒ 触发（超出 P1 范围，接口位保留）", () => {
    const on = only("dominance")
    expect(shouldTriggerSpend(base({ dominated: true }), on)).toEqual({ fire: true, reasons: ["dominance"] })
    expect(shouldTriggerSpend(base({ dominated: false }), on)).toEqual({ fire: false, reasons: [] })
  })

  it("覆盖面纪律：method !== \"action\" 一律不触发（opening 四类 / selectCard）", () => {
    for (const method of ["chooseActive", "switchHands", "rerollDice", "selectCard"]) {
      expect(
        shouldTriggerSpend(
          base({ method, treeCase: "declareEnd", bestPayableValue: 3, tuningsUnlock: true, treeFallback: true, dominated: true }),
          ALL_ON,
        ),
      ).toEqual({ fire: false, reasons: [] })
    }
  })

  it("逐条独立开关：只开某一条时其它不 fire", () => {
    // 面 A：declareEnd + V* > 0 + fallback + dominated
    const a = base({ treeCase: "declareEnd", bestPayableValue: 3, treeFallback: true, dominated: true })
    expect(shouldTriggerSpend(a, only("zero_value_choice"))).toEqual({ fire: true, reasons: ["zero_value_choice"] })
    expect(shouldTriggerSpend(a, only("tree_fallback"))).toEqual({ fire: true, reasons: ["tree_fallback"] })
    expect(shouldTriggerSpend(a, only("dominance"))).toEqual({ fire: true, reasons: ["dominance"] })
    expect(shouldTriggerSpend(a, only("unreachable_high_value"))).toEqual({ fire: false, reasons: [] })
    expect(shouldTriggerSpend(a, only("tuning_unjustified"))).toEqual({ fire: false, reasons: [] })

    // 面 B：declareEnd + V* == 0 + 可解锁
    const b = base({ treeCase: "declareEnd", bestPayableValue: 0, tuningsUnlock: true })
    expect(shouldTriggerSpend(b, only("unreachable_high_value"))).toEqual({ fire: true, reasons: ["unreachable_high_value"] })
    expect(shouldTriggerSpend(b, only("zero_value_choice"))).toEqual({ fire: false, reasons: [] })
    expect(shouldTriggerSpend(b, only("tuning_unjustified"))).toEqual({ fire: false, reasons: [] })

    // 面 C：elementalTuning + V* == 0 + 解锁不了
    const c = base({ treeCase: "elementalTuning", bestPayableValue: 0, tuningsUnlock: false })
    expect(shouldTriggerSpend(c, only("tuning_unjustified"))).toEqual({ fire: true, reasons: ["tuning_unjustified"] })
    expect(shouldTriggerSpend(c, only("zero_value_choice"))).toEqual({ fire: false, reasons: [] })
    expect(shouldTriggerSpend(c, only("unreachable_high_value"))).toEqual({ fire: false, reasons: [] })

    // 全关 ⇒ 永不触发
    expect(shouldTriggerSpend(base({ treeCase: "declareEnd", bestPayableValue: 3, treeFallback: true, dominated: true }), only()))
      .toEqual({ fire: false, reasons: [] })
  })

  it("键序：多条同时命中 ⇒ reasons 按接口声明序全列（三组互相排斥，故最多同时命中 3 条）", () => {
    // ①②③ 由 treeCase + V* 互斥：V* > 0 走 ①，V* == 0 走 ②（declareEnd）或 ③（elementalTuning）
    const r1 = shouldTriggerSpend(base({ treeCase: "declareEnd", bestPayableValue: 3, treeFallback: true, dominated: true }), ALL_ON)
    expect(r1.reasons).toEqual(["zero_value_choice", "tree_fallback", "dominance"])
    expect(r1.fire).toBe(true)

    const r2 = shouldTriggerSpend(base({ treeCase: "declareEnd", bestPayableValue: 0, tuningsUnlock: true, treeFallback: true, dominated: true }), ALL_ON)
    expect(r2.reasons).toEqual(["unreachable_high_value", "tree_fallback", "dominance"])

    const r3 = shouldTriggerSpend(base({ treeCase: "elementalTuning", bestPayableValue: 0, tuningsUnlock: false, treeFallback: true, dominated: true }), ALL_ON)
    expect(r3.reasons).toEqual(["tuning_unjustified", "tree_fallback", "dominance"])
  })

  it("缺省 = 仅 zero_value_choice 开：其余四条即使条件成立也不触发", () => {
    expect(DEFAULT_SPEND_GATE_TRIGGERS).toEqual({
      zero_value_choice: true,
      unreachable_high_value: false,
      tuning_unjustified: false,
      tree_fallback: false,
      dominance: false,
    })
    // ②③④⑤ 的条件全部成立，但缺省下只有 ① 能 fire
    expect(shouldTriggerSpend(base({ treeCase: "declareEnd", bestPayableValue: 3, tuningsUnlock: true, treeFallback: true, dominated: true })))
      .toEqual({ fire: true, reasons: ["zero_value_choice"] })
    // 只有 ②③⑤ 的面 ⇒ 缺省下完全不触发
    expect(shouldTriggerSpend(base({ treeCase: "declareEnd", bestPayableValue: 0, tuningsUnlock: true, treeFallback: true, dominated: true })))
      .toEqual({ fire: false, reasons: [] })
    expect(shouldTriggerSpend(base({ treeCase: "elementalTuning", bestPayableValue: 0, tuningsUnlock: false, treeFallback: true, dominated: true })))
      .toEqual({ fire: false, reasons: [] })
  })
})

describe("resolveSpendGateConfig：缺省与覆盖", () => {
  it("缺省（undefined / {} / {enabled:false}）⇒ enabled=false + 只开 zero_value_choice + killBonus=3 + maxTunings=2", () => {
    for (const input of [undefined, {}, { enabled: false }]) {
      const r = resolveSpendGateConfig(input)
      expect(r.enabled).toBe(false)
      expect(r.triggers).toEqual(DEFAULT_SPEND_GATE_TRIGGERS)
      expect(r.triggers.zero_value_choice).toBe(true)
      expect(r.triggers.unreachable_high_value).toBe(false)
      expect(r.triggers.tuning_unjustified).toBe(false)
      expect(r.triggers.tree_fallback).toBe(false)
      expect(r.triggers.dominance).toBe(false)
      expect(r.killBonus).toBe(DEFAULT_SPEND_KILL_BONUS)
      expect(r.killBonus).toBe(3)
      expect(r.maxTunings).toBe(DEFAULT_SPEND_MAX_TUNINGS)
      expect(r.maxTunings).toBe(2)
    }
  })

  it("enabled 只认字面 true（undefined / false ⇒ 关）", () => {
    expect(resolveSpendGateConfig({ enabled: true }).enabled).toBe(true)
    expect(resolveSpendGateConfig({ enabled: false }).enabled).toBe(false)
    expect(resolveSpendGateConfig({ enabled: undefined }).enabled).toBe(false)
    expect(resolveSpendGateConfig({}).enabled).toBe(false)
    expect(resolveSpendGateConfig().enabled).toBe(false)
  })

  it("triggers 部分覆盖合并缺省（未给键保持缺省）", () => {
    const r = resolveSpendGateConfig({ triggers: { dominance: true, zero_value_choice: false } })
    expect(r.triggers).toEqual({
      zero_value_choice: false,
      unreachable_high_value: false,
      tuning_unjustified: false,
      tree_fallback: false,
      dominance: true,
    })
  })

  it("killBonus / maxTunings 可覆盖（0 也认，不做真值回退）", () => {
    const r = resolveSpendGateConfig({ enabled: true, killBonus: 5, maxTunings: 4 })
    expect(r.killBonus).toBe(5)
    expect(r.maxTunings).toBe(4)
    const zero = resolveSpendGateConfig({ killBonus: 0, maxTunings: 0 })
    expect(zero.killBonus).toBe(0)
    expect(zero.maxTunings).toBe(0)
  })
})

describe("late-play §5 权重：门控缺省与规划器缺省必须一致（防漂移）", () => {
  it("三个新权重的两侧缺省值逐字段相等", () => {
    const resolved = resolveSpendGateConfig()
    // spend-gate 刻意零 import，所以镜像了一份缺省值；这条断言把两侧钉在一起。
    expect(DEFAULT_SPEND_HAND_FLOOR).toBe(DEFAULT_SPEND_CONFIG.handFloor)
    expect(DEFAULT_SPEND_TUNING_HAND_PENALTY).toBe(DEFAULT_SPEND_CONFIG.tuningHandPenalty)
    expect(DEFAULT_SPEND_LATE_PLAY_PENALTY).toBe(DEFAULT_SPEND_CONFIG.latePlayPenalty)
    expect(resolved.handFloor).toBe(DEFAULT_SPEND_CONFIG.handFloor)
    expect(resolved.tuningHandPenalty).toBe(DEFAULT_SPEND_CONFIG.tuningHandPenalty)
    expect(resolved.latePlayPenalty).toBe(DEFAULT_SPEND_CONFIG.latePlayPenalty)
  })

  it("显式给出时覆盖缺省（三个键各自独立）", () => {
    const resolved = resolveSpendGateConfig({ handFloor: 3, tuningHandPenalty: 0, latePlayPenalty: 0 })
    expect(resolved.handFloor).toBe(3)
    expect(resolved.tuningHandPenalty).toBe(0)
    expect(resolved.latePlayPenalty).toBe(0)
  })
})
