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
 * decision-evidence 解码/导出测试（2026-10-26 证据可读性批）。全部离线：
 * 新产物显式键（decisionView / mulligan）与旧产物回落路径（stateSignature / 下一条 infoFlow）
 * 分别钉扎；不跑引擎、不读盘。
 */

import { describe, expect, it } from "vitest"
import { PlanTraceCollector } from "./trace.js"
import type { PlanTraceEntry, PlanTraceFile } from "./trace.js"
import {
  DECISION_EVIDENCE_VISIBILITY,
  exportDecisionEvidence,
  formatDecisionEvidenceRow,
  readDecisionView,
  readMulliganEvidence,
} from "./decision-evidence.js"

type EntryInput = Parameters<PlanTraceCollector["add"]>[0]

const collector = () => new PlanTraceCollector({
  planId: "p000000000001",
  parentPlanId: null,
  side: 0,
  opponentPolicy: "baseline",
})

const actionEntry = (over: Partial<EntryInput> = {}): EntryInput => ({
  round: 1, turn: 0, method: "action", phaseId: null, candidateCount: 3,
  matchedRule: null, fallbackUsed: true, fallbackPolicy: "conservative",
  chosen: { actionCase: "declareEnd" },
  ...over,
})

const switchEntry = (over: Partial<EntryInput> = {}): EntryInput => ({
  round: 0, turn: 0, method: "switchHands", phaseId: null, candidateCount: 5,
  matchedRule: null, fallbackUsed: true, fallbackPolicy: "keep_all",
  chosen: { actionCase: "switchHands", removedDefIds: [] },
  ...over,
})

/** 最小签名字面（本人 = side0：骰面 [cryo,hydro,omni]，手牌 1 张 + 1 张脱敏） */
const SIGNATURE = JSON.stringify({
  roundNumber: 1,
  player: [
    { dice: [1, 2, 8], handCard: [{ definitionId: 330001 }, { definitionId: 0 }] },
    { dice: [0, 0], handCard: [{}, {}] },
  ],
})

describe("readDecisionView：显式键优先，旧产物回落签名", () => {
  it("显式 decisionView 原样返回（source=entry, v1），不受签名影响", () => {
    const view = readDecisionView({
      decisionView: { dice: ["omni"], hand: [311502], opp: { dice: 2, hand: 3 } },
      stateSignature: SIGNATURE,
    }, 0)
    expect(view).toEqual({
      dice: ["omni"],
      hand: [311502],
      opp: { dice: 2, hand: 3 },
      source: "entry",
      viewVersion: 1,
      round: null,
      turn: null,
    })
  })

  it("旧产物：从 stateSignature 解出本人骰面/手牌 + 对手计数（source=signature, v1）", () => {
    const view = readDecisionView({ stateSignature: SIGNATURE }, 0)
    expect(view).toEqual({
      dice: ["cryo", "hydro", "omni"],
      hand: [330001, 0],
      opp: { dice: 2, hand: 2 },
      source: "signature",
      viewVersion: 1,
      round: null,
      turn: null,
    })
  })

  it("v2 sidecar：己方角色 hp/能量/状态/装备 + 剩余动作数按原值返回", () => {
    const view = readDecisionView({
      round: 2,
      turn: 1,
      decisionView: {
        viewVersion: 2,
        dice: ["omni", "omni"],
        hand: [330001],
        opp: { dice: 0, hand: 4 },
        self: [
          { defId: 1209, hp: 10, energy: 3, maxEnergy: 3, status: [303225], equipment: [311303] },
          { defId: 1111, hp: 7, energy: 0, maxEnergy: 3, status: [], equipment: [] },
        ],
        remainingActions: 4,
      },
    }, 0)
    expect(view).toEqual({
      dice: ["omni", "omni"],
      hand: [330001],
      opp: { dice: 0, hand: 4 },
      source: "entry",
      viewVersion: 2,
      round: 2,
      turn: 1,
      remainingActions: 4,
      self: [
        { defId: 1209, hp: 10, energy: 3, maxEnergy: 3, status: [303225], equipment: [311303] },
        { defId: 1111, hp: 7, energy: 0, maxEnergy: 3, status: [], equipment: [] },
      ],
    })
  })

  it("v2 sidecar 缺 remainingActions 读数 ⇒ 键省略（不补 0）", () => {
    const view = readDecisionView({
      decisionView: {
        viewVersion: 2,
        dice: [],
        hand: [],
        opp: { dice: 0, hand: 0 },
        self: [{ defId: 1209, hp: 10, energy: 2, maxEnergy: 3, status: [], equipment: [] }],
      },
    }, 0)
    expect(view!.viewVersion).toBe(2)
    expect(view!.remainingActions).toBeUndefined()
    expect("remainingActions" in view!).toBe(false)
  })

  it("旧产物行的文本标注 [view:signature]（出处可辨，不冒充 state log 验证）", () => {
    const row = {
      side: 0 as const, seq: 2, round: 1, turn: 0, method: "rerollDice" as const, rule: null,
      fallbackUsed: true, fallbackPolicy: "keep_all", chosen: null,
      view: readDecisionView({ stateSignature: SIGNATURE }, 0), mulligan: null,
    }
    expect(formatDecisionEvidenceRow(row)).toContain("[view:signature]")
  })

  it("无 decisionView 且无签名 / 签名不可解析 ⇒ null（不推测）", () => {
    expect(readDecisionView({}, 0)).toBeNull()
    expect(readDecisionView({ stateSignature: "{oops" }, 0)).toBeNull()
  })
})

describe("readMulliganEvidence：显式回写优先，旧产物回落下一条 infoFlow", () => {
  it("显式 mulligan：原样返回（source=entry, complete=true）", () => {
    const c = collector()
    const stored = c.add(switchEntry())
    stored.mulligan = { removedFromHand: [311502], drawnIntoHand: [322014], matchesRequested: true }
    c.add(actionEntry())
    const trace = c.finalize("win", 1)
    expect(readMulliganEvidence(trace, 0)).toEqual({
      removedFromHand: [311502],
      drawnIntoHand: [322014],
      matchesRequested: true,
      source: "entry",
      complete: true,
    })
  })

  it("旧产物回落：下一条条目的 switch moves（折叠 count 展开；对手 side 不计）", () => {
    const c = collector()
    c.add(switchEntry({ chosen: { actionCase: "switchHands", removedDefIds: [311502, 311502] } }))
    c.add(actionEntry({
      method: "chooseActive",
      infoFlow: [
        { kind: "move", who: 0, defId: 311502, area: "hand", reason: "switch", toArea: "pile", toWho: 0, count: 2 },
        { kind: "move", who: 0, defId: 322014, area: "pile", reason: "switch", toArea: "hand", toWho: 0, count: 2 },
        // 对手侧换牌（defId 0）：不进本人证据
        { kind: "move", who: 1, defId: 0, area: "hand", reason: "switch", toArea: "pile", toWho: 1, count: 2 },
      ],
    }))
    const trace = c.finalize("win", 1)
    expect(readMulliganEvidence(trace, 0)).toEqual({
      removedFromHand: [311502, 311502],
      drawnIntoHand: [322014, 322014],
      matchesRequested: true,
      source: "infoFlow",
      complete: true,
    })
  })

  it("旧产物：请求与实际不一致 ⇒ matchesRequested=false；infoFlow 溢出 ⇒ complete=false", () => {
    const c = collector()
    c.add(switchEntry({ chosen: { actionCase: "switchHands", removedDefIds: [311502] } }))
    c.add(actionEntry({
      method: "chooseActive",
      infoFlow: [
        { kind: "move", who: 0, defId: 322014, area: "hand", reason: "switch", toArea: "pile", toWho: 0 },
        { kind: "more", count: 3 },
      ],
    }))
    const trace = c.finalize("win", 1)
    const m = readMulliganEvidence(trace, 0)!
    expect(m.removedFromHand).toEqual([322014])
    expect(m.matchesRequested).toBe(false)
    expect(m.complete).toBe(false)
  })

  it("边界：非 switchHands / 无下一条 / 下一条无 infoFlow ⇒ null", () => {
    const c = collector()
    c.add(switchEntry())
    const trace = c.finalize("win", 1)
    // 无下一条 ⇒ 未观测到执行
    expect(readMulliganEvidence(trace, 0)).toBeNull()

    const c2 = collector()
    c2.add(actionEntry())
    c2.add(switchEntry())
    c2.add(actionEntry({ method: "chooseActive" }))
    const t2 = c2.finalize("win", 1)
    expect(readMulliganEvidence(t2, 0)).toBeNull() // action 条目不是 switchHands
  })
})

describe("exportDecisionEvidence / formatDecisionEvidenceRow", () => {
  it("逐点导出行带 side+seq 关联键与 view/mulligan；文本行含骰面/手牌/换牌段", () => {
    const c = collector()
    const stored = c.add(switchEntry({
      decisionView: { dice: [], hand: [311502, 322014], opp: { dice: 0, hand: 5 } },
      chosen: { actionCase: "switchHands", removedDefIds: [311502] },
      matchedRule: { scope: "opening", priority: 0, reason: "mulligan rules applied" },
      fallbackUsed: false,
      fallbackPolicy: undefined,
    }))
    stored.mulligan = { removedFromHand: [311502], drawnIntoHand: [322014], matchesRequested: true }
    c.add(actionEntry({
      round: 1,
      decisionView: { dice: ["omni", "omni", "pyro"], hand: [330001], opp: { dice: 2, hand: 4 } },
      matchedRule: { scope: "global", priority: 41, reason: "调和" },
      fallbackUsed: false,
      fallbackPolicy: undefined,
    }))
    const trace = c.finalize("win", 2)
    const rows = exportDecisionEvidence(trace)
    expect(rows.map((r) => [r.side, r.seq, r.method])).toEqual([[0, 0, "switchHands"], [0, 1, "action"]])
    expect(rows[0]!.rule).toBe("opening:0")
    expect(rows[0]!.view!.hand).toEqual([311502, 322014])
    // P0-3：round/turn 从 trace 条目进 view（决策点坐标随导出可核）
    expect(rows[0]!.view!.round).toBe(0)
    expect(rows[0]!.view!.turn).toBe(0)
    expect(rows[0]!.mulligan!.matchesRequested).toBe(true)
    expect(rows[1]!.rule).toBe("global:41")
    expect(rows[1]!.view!.dice).toEqual(["omni", "omni", "pyro"])

    const nameOf = (defId: number | undefined) => (defId === 311502 ? "Weapon" : defId === 322014 ? "Food" : `#${defId}`)
    const line = formatDecisionEvidenceRow(rows[0]!, nameOf)
    expect(line).toContain("side0 seq0 r0t0 switchHands")
    expect(line).toContain("hand 311502(Weapon) 322014(Food)")
    expect(line).toContain("mulligan out[311502(Weapon)] in[322014(Food)] matches requested src=entry")
    // 无证据的点：文本明确写"未知"，不猜
    const unknown = formatDecisionEvidenceRow({
      side: 1, seq: 9, round: 2, turn: 0, method: "action", rule: null,
      fallbackUsed: true, fallbackPolicy: "conservative", chosen: null, view: null, mulligan: null,
    })
    expect(unknown).toContain("view unknown")
    expect(unknown).toContain("rule <fallback:conservative>")
  })

  it("--seq 过滤：只导出指定决策点", () => {
    const c = collector()
    for (let i = 0; i < 4; i++) c.add(actionEntry())
    const trace = c.finalize("win", 1)
    expect(exportDecisionEvidence(trace, { seqs: [1, 3] }).map((r) => r.seq)).toEqual([1, 3])
  })

  it("版本门控：同一 v1 输入的渲染逐字节不变（不出现 actions / self 段）", () => {
    const v1Row = {
      side: 0 as const, seq: 0, round: 0, turn: 0, method: "switchHands" as const, rule: "opening:0",
      fallbackUsed: false, chosen: { actionCase: "switchHands" as const, removedDefIds: [311502] },
      view: readDecisionView({ decisionView: { dice: [], hand: [311502, 322014], opp: { dice: 0, hand: 5 } } }, 0),
      mulligan: {
        removedFromHand: [311502], drawnIntoHand: [322014], matchesRequested: true,
        source: "entry" as const, complete: true,
      },
    }
    const nameOf = (defId: number | undefined) => (defId === 311502 ? "Weapon" : defId === 322014 ? "Food" : `#${defId}`)
    expect(formatDecisionEvidenceRow(v1Row, nameOf)).toBe(
      "side0 seq0 r0t0 switchHands | rule opening:0 | dice - | hand 311502(Weapon) 322014(Food) | opp dice0/hand5 | chose switchHands | mulligan out[311502(Weapon)] in[322014(Food)] matches requested src=entry",
    )
  })

  it("v2 sidecar：digest 渲染己方角色 HP/能量/状态/装备与剩余动作数（缺失印 ?，不补 0）", () => {
    const nameOf = (defId: number | undefined) => (defId === 1209 ? "Yelan" : defId === 1111 ? "Kaeya" : defId === 303225 ? "Status" : defId === 311303 ? "Weapon" : `#${defId}`)
    const row = {
      side: 0 as const, seq: 7, round: 2, turn: 1, method: "action" as const, rule: "global:2",
      fallbackUsed: false, chosen: { actionCase: "useSkill" as const, skillDefId: 12093 },
      view: readDecisionView({
        round: 2,
        turn: 1,
        decisionView: {
          viewVersion: 2,
          dice: ["omni", "omni"],
          hand: [330001],
          opp: { dice: 0, hand: 4 },
          self: [
            { defId: 1209, hp: 10, energy: 3, maxEnergy: 3, status: [303225], equipment: [311303] },
            { defId: 1111, hp: 7, energy: 0, maxEnergy: 3, status: [], equipment: [] },
          ],
          remainingActions: 4,
        },
      }, 0),
      mulligan: null,
    }
    const line = formatDecisionEvidenceRow(row, nameOf)
    expect(line).toContain("r2t1 action")
    expect(line).toContain("actions 4")
    expect(line).toContain("self 1209(Yelan) HP10 E3/3 status[303225(Status)] equip[311303(Weapon)] ; 1111(Kaeya) HP7 E0/3 status[] equip[]")
    // 缺失的读数不补 0：remainingActions=null 印 "?"，而不是 0
    const missing = formatDecisionEvidenceRow({ ...row, view: { ...row.view!, remainingActions: null } }, nameOf)
    expect(missing).toContain("actions ?")
    expect(missing).not.toContain("actions 0")
  })

  it("可见性口径常量明确写出本人/对手边界", () => {
    expect(DECISION_EVIDENCE_VISIBILITY).toContain("self-side only")
    expect(DECISION_EVIDENCE_VISIBILITY).toContain("never backfilled")
  })
})
