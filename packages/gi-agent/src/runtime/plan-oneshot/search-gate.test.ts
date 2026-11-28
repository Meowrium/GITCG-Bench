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
 * search-gate 单测（路线 A P0）：四条触发的正反例、`method` 覆盖面纪律、缺省配置
 * （①②④ 开 / ③ 关 / 总开关缺省 false）、配置解析的缺省与覆盖。
 *
 * 纯函数测试：无引擎、无网络、无 IO。
 */

import { describe, expect, it } from "vitest"
import {
  DEFAULT_SEARCH_GATE_TRIGGERS,
  DEFAULT_SEARCH_ISMCTS,
  resolveSearchGateConfig,
  shouldTriggerSearch,
  type SearchGateInput,
} from "./search-gate.js"

const base = (over: Partial<SearchGateInput> = {}): SearchGateInput => ({
  method: "action",
  round: 1,
  hasDeclareEndCandidate: false,
  lethalAvailable: false,
  underThreat: false,
  treeFallback: false,
  ...over,
})

describe("shouldTriggerSearch：四条触发", () => {
  it("① lethal_line：有斩杀候选 ⇒ 触发（无 ⇒ 不触发）", () => {
    expect(shouldTriggerSearch(base({ lethalAvailable: true }))).toEqual({ fire: true, reasons: ["lethal_line"] })
    expect(shouldTriggerSearch(base())).toEqual({ fire: false, reasons: [] })
  })

  it("② under_threat：opp.threat.lethal ⇒ 触发", () => {
    expect(shouldTriggerSearch(base({ underThreat: true }))).toEqual({ fire: true, reasons: ["under_threat"] })
  })

  it("③ end_decision：默认**关**；显式开后需 declareEnd 候选且 round ≥ 2", () => {
    const input = base({ hasDeclareEndCandidate: true, round: 3 })
    expect(shouldTriggerSearch(input)).toEqual({ fire: false, reasons: [] }) // 默认关
    const on = { ...DEFAULT_SEARCH_GATE_TRIGGERS, end_decision: true }
    expect(shouldTriggerSearch(input, on)).toEqual({ fire: true, reasons: ["end_decision"] })
    expect(shouldTriggerSearch(base({ hasDeclareEndCandidate: true, round: 1 }), on)).toEqual({ fire: false, reasons: [] })
    expect(shouldTriggerSearch(base({ round: 5 }), on)).toEqual({ fire: false, reasons: [] })
  })

  it("④ tree_fallback：规则链全未命中 ⇒ 触发", () => {
    expect(shouldTriggerSearch(base({ treeFallback: true }))).toEqual({ fire: true, reasons: ["tree_fallback"] })
  })

  it("多条同时命中 ⇒ reasons 按键序全列（lethal_line → under_threat → end_decision → tree_fallback）", () => {
    const all = { lethal_line: true, under_threat: true, end_decision: true, tree_fallback: true }
    const r = shouldTriggerSearch(base({ lethalAvailable: true, underThreat: true, hasDeclareEndCandidate: true, round: 2, treeFallback: true }), all)
    expect(r.reasons).toEqual(["lethal_line", "under_threat", "end_decision", "tree_fallback"])
    expect(r.fire).toBe(true)
  })

  it("覆盖面纪律：method !== \"action\" 一律不触发（opening 四类 / selectCard）", () => {
    for (const method of ["chooseActive", "switchHands", "rerollDice", "selectCard"]) {
      expect(shouldTriggerSearch(base({ method, lethalAvailable: true, underThreat: true, treeFallback: true })))
        .toEqual({ fire: false, reasons: [] })
    }
  })

  it("单条开关关掉后该条不再触发（逐条独立）", () => {
    const onlyThreat = { ...DEFAULT_SEARCH_GATE_TRIGGERS, lethal_line: false, tree_fallback: false }
    expect(shouldTriggerSearch(base({ lethalAvailable: true, underThreat: true, treeFallback: true }), onlyThreat))
      .toEqual({ fire: true, reasons: ["under_threat"] })
    const none = { lethal_line: false, under_threat: false, end_decision: false, tree_fallback: false }
    expect(shouldTriggerSearch(base({ lethalAvailable: true, underThreat: true, treeFallback: true }), none))
      .toEqual({ fire: false, reasons: [] })
  })
})

describe("resolveSearchGateConfig：缺省与覆盖", () => {
  it("缺省（undefined / {}）⇒ enabled=false + ①②④ 开 / ③ 关 + P0 ISMCTS 子集", () => {
    for (const input of [undefined, {}]) {
      const r = resolveSearchGateConfig(input)
      expect(r.enabled).toBe(false)
      expect(r.triggers).toEqual(DEFAULT_SEARCH_GATE_TRIGGERS)
      expect(r.triggers.end_decision).toBe(false)
      expect(r.ismcts).toEqual(DEFAULT_SEARCH_ISMCTS)
      expect(r.ismcts.determinizations).toBe(8)
      expect(r.ismcts.simulations).toBe(64)
      expect(r.ismcts.timeBudgetMs).toBe(250)
      expect(r.seed).toBeUndefined()
    }
  })

  it("显式 enabled / triggers 覆盖 / ismcts 覆盖 / seed 透传（未给键保持缺省）", () => {
    const r = resolveSearchGateConfig({
      enabled: true,
      triggers: { end_decision: true, under_threat: false },
      ismcts: { determinizations: 2, timeBudgetMs: 5 },
      seed: 12345,
    })
    expect(r.enabled).toBe(true)
    expect(r.triggers).toEqual({ lethal_line: true, under_threat: false, end_decision: true, tree_fallback: true })
    expect(r.ismcts).toEqual({ determinizations: 2, simulations: 64, timeBudgetMs: 5 })
    expect(r.seed).toBe(12345)
  })

  it("enabled 只认字面 true（缺省/其它值 ⇒ 关）", () => {
    expect(resolveSearchGateConfig({ enabled: false }).enabled).toBe(false)
    expect(resolveSearchGateConfig({ enabled: true }).enabled).toBe(true)
    expect(resolveSearchGateConfig({ enabled: undefined }).enabled).toBe(false)
  })
})
