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

import { describe, expect, it } from "vitest"
import { collectPlanFlagSites } from "./flag-sites.js"
// @ts-expect-error viewer.js is plain browser ESM without .d.ts declarations
import { flagChains as viewerFlagChains } from "../../../scripts/plan-tree-viewer/viewer.js"

type ViewerFlagChain = {
  name: string
  writes: Array<{ scope: string }>
  reads: Array<{ scope: string }>
  danglingRead: boolean
}

function comprehensivePlan() {
  const f = (name: string, scope: "flag" | "turnFlag" = "flag") => ({
    field: `plan.${scope}.${name}`,
    op: "==",
    value: false,
  })
  return {
    version: "GamePlanV2",
    rules: [
      {
        priority: 1,
        when: [f("gRead"), { anyOf: [f("anyRead"), { field: "self.active.hp", op: ">=", value: "$plan.turnFlag.dynRead" }] }],
        then: { action_case: "declareEnd" },
        sets: ["gWrite"],
        setsTurn: ["tWrite"],
        thenFallbacks: [
          { then: { action_case: "declareEnd" }, sets: ["fbWrite"], setsTurn: ["fbTurnWrite"] },
        ],
        reason: "global",
      },
    ],
    reflexRules: [
      {
        priority: 2,
        when: [f("rfRead")],
        then: { action_case: "declareEnd" },
        sets: ["rfWrite"],
        thenFallbacks: [{ then: { action_case: "declareEnd" }, setsTurn: ["rfFbWrite"] }],
        reason: "reflex",
      },
    ],
    opening: {
      chooseActive: [{ when: [f("opChoose")], characterDefId: 1104 }],
      mulligan: [{ when: [f("opMull")] }],
      reroll: [{ when: [f("opReroll")] }],
    },
    phases: [
      {
        phaseId: "p1",
        when: [f("phGate")],
        rules: [{ priority: 3, when: [f("phRule")], then: { action_case: "declareEnd" }, sets: ["phWrite"], reason: "ph" }],
      },
    ],
    intents: [
      {
        id: "i1",
        entry_priority: 100,
        entry_when: [f("itEntry")],
        success_when: [f("itSuccess")],
        fail_when: [f("itFail")],
        interrupt_when: [f("itInterrupt")],
        next: [{ to: "i1", priority: 1, condition: [f("itEdge")] }],
        script: { steps: [{ checkpoint: [f("itScript")], then: { action_case: "declareEnd" }, reason: "s" }] },
        handPolicy: {
          protect: [{ cardDefId: 332001, when: [f("itHpProtect")] }],
          preferDiscard: [{ cardDefId: 332002, when: [f("itHpDiscard")] }],
          latePlayMaxRound: [{ cardDefId: 332003, maxRound: 2, when: [f("itHpLate")] }],
        },
        rules: [{ priority: 4, when: [f("itRule")], then: { action_case: "declareEnd" }, sets: ["itWrite"], reason: "it" }],
      },
    ],
    selectCard: [{ when: [f("scRead")], choose: { cardDefId: 332001 } }],
    onDefeatChooseActive: [{ when: [f("odRead")], targetDefId: 1104 }],
    budget: { perTurn: [{ when: [f("bgRead")], diceMax: 6 }] },
    handPolicy: {
      protect: [{ cardDefId: 332001, when: [f("hpProtect")] }],
      preferDiscard: [{ cardDefId: 332002, when: [f("hpDiscard")] }],
      latePlayMaxRound: [{ cardDefId: 332003, maxRound: 2, when: [f("hpLate")] }],
    },
    localSearch: { when: [f("lsRead")] },
    chance: {
      kind: "chance",
      id: "c0",
      when: [f("chRoot")],
      branches: [
        {
          id: "b0",
          when: [f("chBranch")],
          continuation: {
            kind: "decision",
            id: "d0",
            candidates: [
              {
                id: "a0",
                continuation: { kind: "chance", id: "c1", when: [f("chNested")], branches: [] },
              },
            ],
          },
        },
      ],
    },
    roles: {
      switchTriggers: [{ to: 1104, when: [f("rlSwitch")], reason: "r" }],
    },
  }
}

describe("flag-sites：全量扫描与 viewer.js 一致性", () => {
  it("覆盖全部 12+ 合法写入与读取站点（含动态引用、anyOf、嵌套 chance）", () => {
    const plan = comprehensivePlan()
    const summary = collectPlanFlagSites(plan)
    expect(summary.writes.map((w) => w.name).sort()).toEqual([
      "fbTurnWrite", "fbWrite", "gWrite", "itWrite", "phWrite", "rfFbWrite", "rfWrite", "tWrite",
    ])
    expect(summary.reads.some((r) => r.name === "dynRead" && r.dynamic && r.scope === "turn" && r.inAnyOf)).toBe(true)
    expect(summary.reads.some((r) => r.name === "chNested" && !r.isRule)).toBe(true)
    expect(summary.reads.some((r) => r.name === "rlSwitch" && !r.isRule)).toBe(true)
    expect(summary.reads.some((r) => r.name === "rfRead" && r.isRule)).toBe(true)
    expect(summary.reads.some((r) => r.name === "itHpLate" && !r.isRule)).toBe(true)
    expect(summary.reads).toHaveLength(30)
  })

  it("collectPlanFlagSites 与 viewer.js flagChains 读写集合逐项完全一致", () => {
    const plan = comprehensivePlan()
    const ts = collectPlanFlagSites(plan)
    const vw = viewerFlagChains(plan) as ViewerFlagChain[]

    const tsWrites = ts.writes.map((w) => `${w.scope}:${w.name}`).sort()
    const vwWrites = vw.flatMap((c) => c.writes.map((w) => `${w.scope}:${c.name}`)).sort()
    expect(vwWrites).toEqual(tsWrites)

    const tsReads = ts.reads.map((r) => `${r.scope}:${r.name}`).sort()
    const vwReads = vw.flatMap((c) => c.reads.map((r) => `${r.scope}:${c.name}`)).sort()
    expect(vwReads).toEqual(tsReads)
  })

  it("跨层组合：general 写入、single 条件读取时，单树各自报告孤立但组合识别完整", () => {
    const general = { version: "GamePlanV2", rules: [{ priority: 1, when: [], then: { action_case: "declareEnd" }, sets: ["locked"], reason: "g" }] }
    const single = { version: "GamePlanV2", intents: [{ id: "s", entry_priority: 1, entry_when: [{ field: "plan.flag.locked", op: "==", value: false }], rules: [] }] }
    const gs = collectPlanFlagSites(general)
    const ss = collectPlanFlagSites(single)
    expect(gs.writes.map((w) => w.flag)).toEqual(["game:locked"])
    expect(gs.reads).toEqual([])
    expect(ss.writes).toEqual([])
    expect(ss.reads.map((r) => r.flag)).toEqual(["game:locked"])
    expect(viewerFlagChains(single)[0]?.danglingRead).toBe(true)
  })
})
