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
 * mesh-stats 单测（策略网统一设计 §8 验收 ③：合成 mesh 上 unreachableEdges /
 * entryShadowed / orphanIntents 三读数与手算一致；trace 侧 ≥2 个合成 trace fixture）。
 *
 * 全部为纯函数测试：无引擎、无网络、无 LLM。
 */

import { describe, expect, it } from "vitest"
import {
  aggregateMeshTraces,
  buildMeshStatsReport,
  collectMeshStatics,
  formatMeshIntentLine,
  formatMeshScriptLine,
  meshScriptLines,
  MESH_SCRIPTS_HEADER,
  perEntryActionSamples,
  summarizeMeshStatics,
  type MeshPlanInput,
  type MeshTraceEntry,
} from "./mesh-stats.js"
import type { PlanIntentV2 } from "./game-plan-v2.js"
import { buildIntentIndex, emptyIntentSlot, stepIntent } from "./intent-machine.js"

const localRule = (priority: number, extra: Partial<PlanIntentV2["rules"][number]> = {}): PlanIntentV2["rules"][number] => ({
  priority,
  when: [],
  then: { action_case: "declareEnd" },
  reason: `r${priority}`,
  ...extra,
})

// ── 静态 fixture（手算见各 describe 的注释）────────────────────────────

/**
 * fixture A：恒真边遮蔽 + 被遮蔽入口不可达 + 孤立意图。
 *   A（恒真入口 ep100）→ B（恒真边 @100）、→ C（普通边 @50，被 @100 的恒真边遮蔽）
 *   B/C 普通入口；D 恒真入口 ep10（被 A 遮蔽、无人指它）
 */
function fixtureA(): MeshPlanInput {
  return {
    rules: [localRule(1)],
    intents: [
      {
        id: "A", entry_priority: 100, rules: [],
        next: [
          { condition: [], to: "B", priority: 100 },
          { condition: [{ field: "self.active.energy", op: ">=", value: 3 }], to: "C", priority: 50 },
        ],
      },
      { id: "B", entry_when: [{ field: "self.active.energy", op: ">=", value: 2 }], entry_priority: 50, rules: [] },
      { id: "C", entry_when: [{ field: "self.active.hp", op: "<=", value: 4 }], entry_priority: 40, rules: [] },
      { id: "D", entry_priority: 10, rules: [] },
    ],
  }
}

/**
 * fixture B：环只能经**非恒真入口**进入（A ↔ B），C 是被遮蔽且无人指的恒真入口。
 *   A 普通入口 ep100（局部规则 2 条）→ B（普通边 @10）；B 恒真入口 ep50 → A（普通边 @5）
 *   C 恒真入口 ep10（被 B 遮蔽）
 */
function fixtureB(): MeshPlanInput {
  return {
    intents: [
      {
        id: "A",
        entry_when: [{ field: "self.active.energy", op: ">=", value: 3 }],
        entry_priority: 100,
        rules: [
          localRule(10, { sets: ["ready"], then: { action_case: "useSkill", skill_type: "elemental_skill" } }),
          localRule(20, { when: [{ anyOf: [{ field: "plan.flag.ready", op: "==", value: true }] }] }),
        ],
        next: [{ condition: [{ field: "plan.flag.ready", op: "==", value: true }], to: "B", priority: 10 }],
      },
      {
        id: "B",
        entry_priority: 50,
        rules: [localRule(5)],
        next: [{ condition: [{ field: "self.active.hp", op: "<=", value: 3 }], to: "A", priority: 5 }],
      },
      { id: "C", entry_priority: 10, rules: [] },
    ],
  }
}

/**
 * fixture C：被遮蔽的恒真入口**仍可经声明边到达**（unreachableIntents ≠ entryShadowed）。
 *   X 恒真入口 ep100 → Y（普通边 @1）；Y 恒真入口 ep50（被 X 遮蔽）；Z 普通入口 ep10（无人指）
 */
function fixtureC(): MeshPlanInput {
  return {
    intents: [
      { id: "X", entry_priority: 100, rules: [], next: [{ condition: [{ field: "plan.flag.go", op: "==", value: true }], to: "Y", priority: 1 }] },
      { id: "Y", entry_priority: 50, rules: [] },
      { id: "Z", entry_when: [{ field: "self.active.hp", op: "<=", value: 4 }], entry_priority: 10, rules: [] },
    ],
  }
}

/** fixture D：GamePlanV1 等价（无 intents 键）——零意图网 */
function fixtureD(): MeshPlanInput {
  return {
    rules: [localRule(1)],
    phases: [{ phaseId: "setup", when: [], rules: [localRule(2)] }],
  }
}

describe("静态侧 §6.2：fixture A（恒真边遮蔽 + 被遮蔽入口不可达 + 孤立意图）", () => {
  const model = collectMeshStatics(fixtureA())
  const s = summarizeMeshStatics(model)

  it("计数与 E_eff / R", () => {
    expect(s.intents).toBe(4)
    expect(s.edges).toBe(2)
    expect(s.zeroIntent).toBe(false)
    expect(s.tautologicalEntryWinner).toBe("A")
    // E_eff = 普通入口（声明序：B, C）+ 恒真族最高优先级者（A）
    expect(s.effectiveEntries).toEqual(["B", "C", "A"])
    expect(s.reachableIntents).toEqual(["A", "B", "C"])
    expect(s.unknown.entryIntents).toEqual(["B", "C"])
  })

  it("entryShadowed / orphanIntents / unreachable*（三读数手算一致）", () => {
    expect(s.entryShadowedIntents).toEqual(["D"])
    expect(s.orphanIntents).toEqual(["D"])
    expect(s.shadowedEdges).toEqual(["A->C@50"])
    expect(s.endpointUnreachableEdges).toEqual([])
    expect(s.unreachableEdges).toEqual(["A->C@50"])
    expect(s.unreachableIntents).toEqual(["D"])
  })

  it("unknown 桶只装条件不可判定项（禁读作死边）", () => {
    // A→B 恒真（机械确定）、A→C 被遮蔽（死边）⇒ 无 undecided 边
    expect(s.unknown.edges).toEqual([])
    expect(s.unknown.note).toContain("UNDECIDED")
    expect(s.danglingEdges).toEqual([])
  })
})

describe("静态侧 §6.2：fixture B（环只经非恒真入口可达）", () => {
  const model = collectMeshStatics(fixtureB())
  const s = summarizeMeshStatics(model)

  it("R = {A,B}：A 由非恒真入口进入后沿边闭合出环", () => {
    expect(s.tautologicalEntryWinner).toBe("B")
    expect(s.entryShadowedIntents).toEqual(["C"])
    expect(s.effectiveEntries).toEqual(["A", "B"])
    expect(s.reachableIntents).toEqual(["A", "B"])
    expect(s.unreachableIntents).toEqual(["C"])
    expect(s.orphanIntents).toEqual(["C"])
    expect(s.shadowedEdges).toEqual([])
    expect(s.unreachableEdges).toEqual([])
    expect(s.unknown.edges).toEqual(["A->B@10", "B->A@5"])
  })

  it("outEdges/inEdges 结构：环的两条边互为出入边", () => {
    expect(model.outEdges.get("A")?.map((e) => e.key)).toEqual(["A->B@10"])
    expect(model.inEdges.get("A")?.map((e) => e.key)).toEqual(["B->A@5"])
    expect(model.inEdges.get("B")?.map((e) => e.key)).toEqual(["A->B@10"])
    expect(model.inEdges.get("C")).toBeUndefined()
  })
})

describe("静态侧 §6.2：fixture C（被遮蔽入口经声明边可达 ⇒ 两组读数不同）", () => {
  const s = summarizeMeshStatics(collectMeshStatics(fixtureC()))

  it("entryShadowed=[Y] 但 unreachableIntents=[]（Y 由 X 的边到达）", () => {
    expect(s.entryShadowedIntents).toEqual(["Y"])
    expect(s.unreachableIntents).toEqual([])
    expect(s.reachableIntents).toEqual(["X", "Y", "Z"])
    expect(s.orphanIntents).toEqual(["Z"])
    expect(s.unreachableEdges).toEqual([])
    expect(s.unknown.edges).toEqual(["X->Y@1"])
  })
})

describe("静态侧：fixture D（V1 等价：无 intents）与悬空边诊断", () => {
  it("V1 树 = 零意图网（zeroIntent），全部读数空", () => {
    const s = summarizeMeshStatics(collectMeshStatics(fixtureD()))
    expect(s).toMatchObject({
      intents: 0,
      edges: 0,
      zeroIntent: true,
      intentIds: [],
      orphanIntents: [],
      entryShadowedIntents: [],
      tautologicalEntryWinner: null,
      effectiveEntries: [],
      reachableIntents: [],
      unreachableIntents: [],
      shadowedEdges: [],
      unreachableEdges: [],
      danglingEdges: [],
    })
    expect(s.unknown.edges).toEqual([])
  })

  it("单个意图不算孤立（§6.1：终局意图合法）", () => {
    const s = summarizeMeshStatics(collectMeshStatics({ intents: [{ id: "only", entry_priority: 1, rules: [localRule(1)] }] }))
    expect(s.intents).toBe(1)
    expect(s.orphanIntents).toEqual([])
  })

  it("悬空边进 danglingEdges 且不参与图论（校验 #2 的前置兜底）", () => {
    const plan: MeshPlanInput = {
      intents: [
        { id: "A", entry_when: [{ field: "self.active.hp", op: "<=", value: 4 }], entry_priority: 1, rules: [], next: [{ condition: [], to: "ghost", priority: 1 }] },
        { id: "B", entry_priority: 2, rules: [localRule(1)] },
      ],
    }
    const s = summarizeMeshStatics(collectMeshStatics(plan))
    expect(s.danglingEdges).toEqual(["A->ghost@1"])
    // B 恒真入口；A 有普通入口 ⇒ E_eff = {A, B}，A→ghost 不产生可达性
    expect(s.unreachableIntents).toEqual([])
    expect(s.unreachableEdges).toEqual([])
  })
})

// ── trace 侧 fixture（手算见各 describe 的注释）────────────────────────

/**
 * trace T1（挂在 fixture B 的静态树上；A↔B 环）：
 *   A entry → A → A→B edge → B → B → max_actions_reached(B) → A entry → A
 * A 的进入样本 [1, 1]（第一次进入花了 1 个动作、第二次也是 1），B 的样本 [2]。
 */
function traceT1(): MeshTraceEntry[] {
  return [
    { matchedRuleKey: null, intent: { id: "A", transition: "entry", from: null, actions: 0, entryPriority: 100 } },
    { matchedRuleKey: "intent:A:global:10", intent: { id: "A", transition: null, from: null, actions: 1 } },
    {
      matchedRuleKey: null,
      thenMiss: ["intent:B:global:5"],
      thenMissAvailability: ["intent:B:global:5"],
      intent: { id: "B", transition: "edge", from: "A", actions: 0 },
    },
    { matchedRuleKey: null, intent: { id: "B", transition: null, from: null, actions: 1 } },
    { matchedRuleKey: null, intent: { id: "B", transition: null, from: null, actions: 2 } },
    {
      matchedRuleKey: null,
      intent: { id: null, transition: "max_actions_reached", from: "B", actions: 2 },
      intentVerdict: { id: "B", verdict: "max_actions_reached" },
    },
    { matchedRuleKey: null, intent: { id: "A", transition: "entry", from: null, actions: 0, entryPriority: 100 } },
    { matchedRuleKey: null, intent: { id: "A", transition: null, from: null, actions: 1 } },
  ]
}

/**
 * trace T2（挂在 fixture C 的静态树上；X 恒真入口 → Y，Z 普通入口）：
 *   Z entry(fail) → Q entry（未声明意图）→ Q → Q→Y edge（未声明边）→ success_condition(Y)
 * X 从未活跃 ⇒ X→Y 的 edgeFireRate = n/a（null，不报 0）。
 */
function traceT2(): MeshTraceEntry[] {
  return [
    {
      matchedRuleKey: null,
      intent: { id: "Z", transition: "entry", from: null, actions: 0, entryPriority: 10 },
      intentVerdict: { id: "Z", verdict: "fail" },
    },
    { matchedRuleKey: null, intent: { id: "Q", transition: "entry", from: null, actions: 0 } },
    { matchedRuleKey: null, intent: { id: "Q", transition: null, from: null, actions: 1 } },
    { matchedRuleKey: null, intent: { id: "Y", transition: "edge", from: "Q", actions: 0 } },
    {
      matchedRuleKey: null,
      intent: { id: null, transition: "success_condition", from: "Y", actions: 0 },
      intentVerdict: { id: "Y", verdict: "success" },
    },
  ]
}

describe("trace 侧 §6.1：T1（进入/边触发/判定/粘滞/三分）", () => {
  const model = collectMeshStatics(fixtureB())
  const t = aggregateMeshTraces(model, [traceT1()])
  const byId = (id: string) => t.intents.find((i) => i.id === id)!

  it("entries / activations / decisions 手算一致（决策按转移前的活跃意图归属，D-a）", () => {
    expect(t.entries).toBe(8)
    // D-a：第 2 条（A→B edge 点火）的决策算 A 的退出评估 ⇒ A=4+1=5、B=3-1=2
    expect(byId("A")).toMatchObject({ entries: 2, edgeIn: 0, activations: 2, decisions: 5 })
    expect(byId("B")).toMatchObject({ entries: 0, edgeIn: 1, activations: 1, decisions: 2 })
    expect(byId("C")).toMatchObject({ entries: 0, edgeIn: 0, activations: 0, decisions: 0, actions: null })
    expect(byId("C").writerAvailability).toBeNull()
  })

  it("per-entry 动作数分布（粘滞探测；偶数样本取中位平均）", () => {
    expect(byId("A").actions).toEqual({ samples: 2, min: 1, median: 1, max: 1 })
    expect(byId("B").actions).toEqual({ samples: 1, min: 2, median: 2, max: 2 })
  })

  it("verdicts 四计数与 verdictTotals", () => {
    expect(byId("B").verdicts).toEqual({ success: 0, fail: 0, interrupt: 0, maxActions: 1 })
    expect(byId("A").verdicts).toEqual({ success: 0, fail: 0, interrupt: 0, maxActions: 0 })
    expect(t.verdictTotals).toEqual({ success: 0, fail: 0, interrupt: 0, maxActions: 1 })
  })

  it("edgeFires / edgeFireRate（分母 = 源意图内决策数）", () => {
    const ab = t.edges.find((e) => e.pairKey === "A->B")!
    const ba = t.edges.find((e) => e.pairKey === "B->A")!
    expect(ab).toMatchObject({ fires: 1, sourceDecisions: 5, fireRate: 0.2, declared: true, duplicatePair: false })
    expect(ba).toMatchObject({ fires: 0, sourceDecisions: 2, fireRate: 0, declared: true })
    expect(t.fireRateNa).toBe(0)
    expect(t.undeclaredIntents).toEqual([])
    expect(t.undeclaredEdges).toEqual([])
  })

  it("intentRuleCounts（ruleRef = intent:<id>:global:<p>）与 writer 三分 / dilute 读数", () => {
    const a = byId("A")
    expect(a.rules.map((r) => [r.ruleRef, r.priority, r.hits, r.thenMiss])).toEqual([
      ["intent:A:global:10", 10, 1, 0],
      ["intent:A:global:20", 20, 0, 0],
    ])
    expect(a.ruleTotals).toEqual({ hits: 1, thenMiss: 0, availability: 0, previewFiltered: 0, disabled: 0, constraint: 0 })
    // 只有 priority 10 的规则写 flag ⇒ writer 行只有它
    expect(a.writerAvailability?.rules.map((r) => r.ruleRef)).toEqual(["intent:A:global:10"])
    // priority 20 的序列字段引用全在 anyOf 里 ⇒ 意图内 dilute
    expect(a.sequenceRefs).toEqual({ rules: 2, sequenceRefs: 1, inAnyOf: 1, dilutedRules: ["intent:A:global:20"] })
    const b = byId("B")
    expect(b.rules.map((r) => [r.ruleRef, r.hits, r.thenMiss, r.availability, r.constraint])).toEqual([
      ["intent:B:global:5", 0, 1, 1, 0],
    ])
    expect(b.writerAvailability).toBeNull()
  })

  it("perEntryActionSamples 直接可读（进入界定 = entry/edge 或 id 变化）", () => {
    const samples = perEntryActionSamples([traceT1()])
    expect([...samples.entries()]).toEqual([["A", [1, 1]], ["B", [2]]])
  })
})

describe("trace 侧 §6.1：T2（未声明意图/边 + n/a edgeFireRate + 判定）", () => {
  const model = collectMeshStatics(fixtureC())
  const t = aggregateMeshTraces(model, [traceT2()])
  const byId = (id: string) => t.intents.find((i) => i.id === id)!

  it("逐意图读数（含 trace-only 意图 Q）", () => {
    expect(t.entries).toBe(5)
    expect(byId("Z")).toMatchObject({ entries: 1, edgeIn: 0, activations: 1, decisions: 1 })
    expect(byId("Z").verdicts).toEqual({ success: 0, fail: 1, interrupt: 0, maxActions: 0 })
    // D-a：Q→Y 点火的决策算 Q 的退出评估 ⇒ Y 没有自己的决策（进入即转移，随后判定在 id=null 处）
    expect(byId("Y")).toMatchObject({ entries: 0, edgeIn: 1, activations: 1, decisions: 0 })
    expect(byId("Y").verdicts).toEqual({ success: 1, fail: 0, interrupt: 0, maxActions: 0 })
    expect(byId("Q")).toMatchObject({ entries: 1, edgeIn: 0, activations: 1, decisions: 3 })
    expect(byId("Q").actions).toEqual({ samples: 1, min: 1, median: 1, max: 1 })
    expect(byId("X")).toMatchObject({ entries: 0, decisions: 0, actions: null })
    expect(t.verdictTotals).toEqual({ success: 1, fail: 1, interrupt: 0, maxActions: 0 })
  })

  it("edgeFireRate：源意图从未活跃 = null（n/a，不报 0）+ 未声明边标注", () => {
    const xy = t.edges.find((e) => e.pairKey === "X->Y")!
    const qy = t.edges.find((e) => e.pairKey === "Q->Y")!
    expect(xy).toMatchObject({ fires: 0, sourceDecisions: 0, fireRate: null, declared: true, shadowed: false })
    expect(qy).toMatchObject({ fires: 1, sourceDecisions: 3, fireRate: 1 / 3, declared: false })
    expect(t.fireRateNa).toBe(1)
    expect(t.undeclaredIntents).toEqual(["Q"])
    expect(t.undeclaredEdges).toEqual(["Q->Y"])
  })

  it("空 trace 时读数为 0/空（不抛错）", () => {
    const empty = aggregateMeshTraces(model, [])
    expect(empty.entries).toBe(0)
    expect(empty.verdictTotals).toEqual({ success: 0, fail: 0, interrupt: 0, maxActions: 0 })
    expect(empty.undeclaredIntents).toEqual([])
    // 声明边照常成行；源意图从未活跃 ⇒ n/a（null）
    expect(empty.edges.map((e) => [e.pairKey, e.fires, e.fireRate])).toEqual([["X->Y", 0, null]])
    expect(empty.fireRateNa).toBe(1)
  })
})

describe("D-a 回归：双意图网唯一出边点火时，源意图决策数必须包含那次点火决策", () => {
  // 静态：A --(恒真? 否)--> B，A 是唯一非恒真入口（E_eff={A}），B 只能由该边到达。
  const modelA = collectMeshStatics({
    intents: [
      { id: "A", entry_priority: 100, entry_when: [{ field: "round", op: "<=", value: 1 }], rules: [] },
      { id: "B", entry_priority: 10, entry_when: [{ field: "round", op: ">=", value: 2 }], rules: [], next: [] },
    ],
  } as unknown as Parameters<typeof collectMeshStatics>[0])
  // 静态边挂在 A 上（B 无出边）；这里改用显式声明：A.next=[{to:"B",priority:1}]
  const model = collectMeshStatics({
    intents: [
      {
        id: "A",
        entry_priority: 100,
        entry_when: [{ field: "round", op: "<=", value: 1 }],
        rules: [],
        next: [{ condition: [], to: "B", priority: 1 }],
      },
      { id: "B", entry_priority: 10, entry_when: [{ field: "round", op: ">=", value: 2 }], rules: [] },
    ],
  } as unknown as Parameters<typeof collectMeshStatics>[0])

  it("A→B 点火的决策归属 A（源意图），B 只拿到进入之后的决策", () => {
    const t = aggregateMeshTraces(model, [[
      { matchedRuleKey: null, intent: { id: "A", transition: "entry", from: null, actions: 0 } },
      { matchedRuleKey: null, intent: { id: "A", transition: null, from: null, actions: 1 } },
      // 唯一一次边点火：transition=edge，from=A、id=B（§4.4 的 id 已是目标意图）
      { matchedRuleKey: null, intent: { id: "B", transition: "edge", from: "A", actions: 0 } },
      { matchedRuleKey: null, intent: { id: "B", transition: null, from: null, actions: 1 } },
    ]])
    const byId = (id: string) => t.intents.find((i) => i.id === id)!
    expect(byId("A").decisions).toBe(3) // 2 个 A 内决策 + 点火那次（修正前为 2）
    expect(byId("B").decisions).toBe(1) // 修正前为 2
    const ab = t.edges.find((e) => e.pairKey === "A->B")!
    expect(ab).toMatchObject({ fires: 1, sourceDecisions: 3, fireRate: 1 / 3, declared: true })
    expect(t.fireRateNa).toBe(0)
  })

  it("对照：同一 trace 在旧口径下（不把点火算给源）会读成 0.5，本测试锁定新口径", () => {
    expect(modelA.intentIds).toEqual(["A", "B"])
    const t = aggregateMeshTraces(modelA, [[
      { matchedRuleKey: null, intent: { id: "A", transition: "entry", from: null, actions: 0 } },
      { matchedRuleKey: null, intent: { id: "A", transition: null, from: null, actions: 1 } },
      { matchedRuleKey: null, intent: { id: "B", transition: "edge", from: "A", actions: 0 } },
      { matchedRuleKey: null, intent: { id: "B", transition: null, from: null, actions: 1 } },
    ]])
    // modelA 没有声明 A→B 边（B 的 next 为空）：该转移进 undeclaredEdges，但仍按 D-a 归属
    expect(t.intents.find((i) => i.id === "A")!.decisions).toBe(3)
    expect(t.undeclaredEdges).toEqual(["A->B"])
  })
})

describe("报告装配：静态 + trace + 告警 + 护栏", () => {
  it("fixture A + T1：三读数与告警同源", () => {
    const report = buildMeshStatsReport({ plan: fixtureA(), traces: [traceT1()] })
    expect(report.static.unreachableIntents).toEqual(["D"])
    expect(report.static.unreachableEdges).toEqual(["A->C@50"])
    expect(report.static.orphanIntents).toEqual(["D"])
    expect(report.warnings.some((w) => w.includes("孤立意图 1 个：D"))).toBe(true)
    expect(report.warnings.some((w) => w.includes("机械不可达意图 1 个：D"))).toBe(true)
    expect(report.warnings.some((w) => w.includes("被恒真边遮蔽的死边 1 条：A->C@50"))).toBe(true)
    expect(report.guards.join(" ")).toContain("unknown 不得读作死边")
  })

  it("零意图树的告警是一等读数（zeroIntentPlans 的静态腿）", () => {
    const report = buildMeshStatsReport({ plan: fixtureD() })
    expect(report.static.zeroIntent).toBe(true)
    expect(report.warnings).toContain("该树无意图层（zeroIntentPlans +1）：未声明任何 intents/edges，mesh 读数全空")
    expect(report.trace.intents).toEqual([])
  })

  it("trace 与静态树不一致时进告警（不阻断）", () => {
    const report = buildMeshStatsReport({ plan: fixtureC(), traces: [traceT2()] })
    expect(report.warnings.some((w) => w.includes("trace 出现静态树没有的意图 1 个：Q"))).toBe(true)
    expect(report.warnings.some((w) => w.includes("trace 出现静态树未声明的边转移 1 条：Q->Y"))).toBe(true)
  })

  it("外部 warnings 原样合并（调用侧口径不丢）", () => {
    const report = buildMeshStatsReport({ plan: fixtureD(), warnings: ["caller note"] })
    expect(report.warnings[0]).toBe("caller note")
  })
})

/**
 * P1-5（2026-09-20）disabled 细分读数：`thenMissDisabled` 是 availability 的**嵌套子读数**
 * （fixtureB 的 A 规则 10 写 flag ⇒ 也是 writer 行）——并列计数、只作细分展示，
 * **不进 constraint 减除式**（constraint 仍 = thenMiss − availability − previewFiltered）。
 */
describe("trace 侧 × P1-5 disabled 细分读数", () => {
  const model = collectMeshStatics(fixtureB())

  /** A 意图内规则 10：1 命中 + thenMiss 3（availability 2，其中 disabled 1） */
  const traceWith = (disabled: boolean): MeshTraceEntry[] => [
    { matchedRuleKey: "intent:A:global:10", intent: { id: "A", transition: "entry", from: null, actions: 0, entryPriority: 100 } },
    {
      matchedRuleKey: null,
      thenMiss: ["intent:A:global:10", "intent:A:global:10", "intent:A:global:10"],
      thenMissAvailability: ["intent:A:global:10", "intent:A:global:10"],
      ...(disabled ? { thenMissDisabled: ["intent:A:global:10"] } : {}),
      intent: { id: "A", transition: null, from: null, actions: 1 },
    },
  ]
  const rowOf = (disabled: boolean) => {
    const t = aggregateMeshTraces(model, [traceWith(disabled)])
    return t.intents.find((i) => i.id === "A")!.rules.find((r) => r.ruleRef === "intent:A:global:10")!
  }
  const intentOf = (disabled: boolean) =>
    aggregateMeshTraces(model, [traceWith(disabled)]).intents.find((i) => i.id === "A")!

  it("并列计数（缺键 = 0）；constraint 逐字节同值（disabled 不进减除式）", () => {
    const withD = rowOf(true)
    const withoutD = rowOf(false)
    expect(withD).toMatchObject({ hits: 1, thenMiss: 3, availability: 2, previewFiltered: 0, disabled: 1, constraint: 1 })
    expect(withoutD).toMatchObject({ hits: 1, thenMiss: 3, availability: 2, previewFiltered: 0, disabled: 0, constraint: 1 })
    expect(withD.constraint).toBe(withoutD.constraint)
    // 嵌套口径：disabled 只在 availability 内部细分，不会超过它
    expect(withD.disabled).toBeLessThanOrEqual(withD.availability)
  })

  it("ruleTotals / writerAvailability 求和含 disabled，且各自 constraint 不变", () => {
    const aWith = intentOf(true)
    const aWithout = intentOf(false)
    expect(aWith.ruleTotals).toMatchObject({ hits: 1, thenMiss: 3, availability: 2, disabled: 1, constraint: 1 })
    expect(aWith.writerAvailability).toMatchObject({ hits: 1, thenMiss: 3, availability: 2, disabled: 1, constraint: 1 })
    expect(aWithout.ruleTotals).toMatchObject({ disabled: 0, constraint: 1 })
    expect(aWithout.writerAvailability).toMatchObject({ disabled: 0, constraint: 1 })
    expect(aWith.ruleTotals.constraint).toBe(aWithout.ruleTotals.constraint)
    expect(aWith.writerAvailability!.constraint).toBe(aWithout.writerAvailability!.constraint)
  })

  it("逐意图行渲染：disabled > 0 时括注 `,dN`；= 0 时逐字节退化为旧形态", () => {
    const lineWith = formatMeshIntentLine(intentOf(true), undefined)
    const lineWithout = formatMeshIntentLine(intentOf(false), undefined)
    expect(lineWith).toContain("intent:A:global:10 hits1/thenMiss3(av2,pf0,d1,c1)")
    expect(lineWithout).toContain("intent:A:global:10 hits1/thenMiss3(av2,pf0,c1)")
    expect(lineWithout).not.toContain(",d")
  })
})

// ── 方案 B P2：脚本读数（`scripts:` 子节的数据面 + 渲染）──────────────────
describe("P2 脚本读数：逐意图/逐步 hits·thenMiss 三分·事件计数 + 渲染", () => {
  /** 静态树：意图 S 声明两段脚本（步 0 有 id；步 1 无 checkpoint = 恒真）+ restart */
  const scriptPlan = (after?: "fallback-to-rules" | "restart"): MeshPlanInput => ({
    intents: [{
      id: "S",
      entry_priority: 10,
      rules: [localRule(7)],
      script: {
        steps: [
          { id: "buff", then: { action_case: "playCard", card_def_id: 322008 }, reason: "先铺" },
          { checkpoint: [{ field: "round", op: ">=", value: 2 }], then: { action_case: "declareEnd" }, reason: "再收" },
        ],
        ...(after !== undefined ? { after_exhausted: after } : {}),
      },
    }],
  })

  /** trace：步 0 命中 1 次 + thenMiss 三分 1 次；步 1 命中 1 次（末步消费 ⇒ exhausted） */
  const scriptTrace = (): MeshTraceEntry[] => [
    {
      matchedRuleKey: "intent:S:script:0",
      script: { intent: "S", step: 0, event: "advance", id: "buff" },
      intent: { id: "S", transition: "entry", from: null, actions: 0 },
    },
    {
      matchedRuleKey: null,
      thenMiss: ["intent:S:script:0"],
      thenMissAvailability: ["intent:S:script:0"],
      script: { intent: "S", step: 0, event: "step_miss", policy: "fallback-to-rules", id: "buff" },
      intent: { id: "S", transition: null, from: null, actions: 1 },
    },
    {
      matchedRuleKey: "intent:S:script:1",
      script: { intent: "S", step: 2, event: "exhausted" },
      intent: { id: "S", transition: null, from: null, actions: 2 },
    },
    {
      // P2 增量：多事件序列（连续 skip-step + 终局 exhausted）——逐事件计入
      matchedRuleKey: null,
      script: {
        intent: "S",
        step: 2,
        event: "exhausted",
        events: [
          { step: 0, event: "checkpoint_fail", policy: "skip-step" },
          { step: 1, event: "checkpoint_fail", policy: "skip-step" },
          { step: 2, event: "exhausted" },
        ],
      },
      intent: { id: "S", transition: null, from: null, actions: 3 },
    },
  ]

  it("逐意图/逐步读数：hits / thenMiss(av,pf,c) / 事件计数 / 尾段 exhausted", () => {
    const model = collectMeshStatics(scriptPlan())
    const readout = aggregateMeshTraces(model, [scriptTrace()])
    expect(readout.scripts).toHaveLength(1)
    const s = readout.scripts![0]
    expect(s).toMatchObject({ id: "S", steps: 2, afterExhausted: "fallback-to-rules" })
    // 步 0：hits 1、thenMiss 1（全 availability ⇒ constraint 0）、事件 advance1/miss1/cf0/ab0；写了下 id
    expect(s.rows[0]).toMatchObject({
      // 步 0 **没写** checkpoint ⇒ 恒真（"省略/[] = 恒真"的读数；合法形态，不是 lint 的冗余形态）
      ruleRef: "intent:S:script:0", step: 0, id: "buff", tautologicalCheckpoint: true,
      hits: 1, thenMiss: 1, availability: 1, previewFiltered: 0, constraint: 0,
      // 步 0 的事件：advance 1 + step_miss 1 + 序列里的 skip-step 1
      events: { advance: 1, stepMiss: 1, checkpointFail: 1, abort: 0 },
    })
    // 步 1：hits 1；序列里的两次 skip-step 计入 checkpointFail（步 0/步 1 各一次）
    expect(s.rows[1]).toMatchObject({
      ruleRef: "intent:S:script:1", step: 1, tautologicalCheckpoint: false,
      hits: 1, thenMiss: 0, events: { advance: 0, stepMiss: 0, checkpointFail: 1, abort: 0 },
    })
    expect(s.rows[0].events.checkpointFail).toBe(1)
    // 整脚本：exhausted 2 次（两条终局事件）、restart 0；逐步行不含 exhausted/restart
    expect(s.events).toEqual({ advance: 1, stepMiss: 1, checkpointFail: 2, abort: 0, exhausted: 2, restart: 0 })
    expect(s.totals).toMatchObject({ hits: 2, thenMiss: 1, availability: 1, constraint: 0 })
  })

  it("after_exhausted = restart 读进读数；trace-only 步序追加为额外行", () => {
    const model = collectMeshStatics(scriptPlan("restart"))
    const readout = aggregateMeshTraces(model, [[
      { matchedRuleKey: null, script: { intent: "S", step: 0, event: "restart" } },
      // 静态只声明 2 步，但 trace 出现步 3（旧产物/异常）⇒ 追加行（ruleRef 可解析）
      { matchedRuleKey: "intent:S:script:3", script: { intent: "S", step: 4, event: "restart" } },
    ]])
    const s = readout.scripts![0]
    expect(s.afterExhausted).toBe("restart")
    expect(s.events.restart).toBe(2)
    expect(s.events.exhausted).toBe(0)
    expect(s.rows.map((r) => r.step)).toEqual([0, 1, 3])
    expect(s.rows[2].ruleRef).toBe("intent:S:script:3")
    expect(s.rows[2].step).toBe(3)
  })

  it("无脚本面 ⇒ `scripts` 键省略（旧调用方逐字节兼容）", () => {
    const readout = aggregateMeshTraces(collectMeshStatics(fixtureB()), [traceT1()])
    expect(readout.scripts).toBeUndefined()
    expect("scripts" in readout).toBe(false)
    // 报告装配层同样不落键
    expect(buildMeshStatsReport({ plan: fixtureB(), traces: [traceT1()] }).trace.scripts).toBeUndefined()
  })

  it("formatMeshScriptLine / meshScriptLines / MESH_SCRIPTS_HEADER（渲染形状钉住）", () => {
    const readout = aggregateMeshTraces(collectMeshStatics(scriptPlan("restart")), [scriptTrace()])
    const lines = meshScriptLines(readout)
    expect(MESH_SCRIPTS_HEADER).toBe("scripts:")
    expect(lines).toHaveLength(1)
    expect(lines[0]).toBe(formatMeshScriptLine(readout.scripts![0]))
    expect(lines[0]).toContain("script intent S steps=2 after_exhausted=restart")
    // `,taut` = checkpoint 省略/空（恒真读数）；括号内字段序 = av,pf,[d],c,[taut]
    expect(lines[0]).toContain("intent:S:script:0(id=buff) hits1/thenMiss1(av1,pf0,c0,taut) ev adv1/miss1/cf1/ab0")
    expect(lines[0]).toContain("intent:S:script:1 hits1/thenMiss0(av0,pf0,c0) ev adv0/miss0/cf1/ab0")
    expect(lines[0]).toContain("tail exhausted2/restart0")
    // 无脚本面 ⇒ 零行（装配层据此不出子节）
    expect(meshScriptLines(aggregateMeshTraces(collectMeshStatics(fixtureB()), []))).toEqual([])
  })
})

describe("P0-C：退出与显式边双满足、edgeChecks 分母与同拍重入统计", () => {
  function makeLeadPlan(horizonMin?: number): MeshPlanInput {
    return {
      rules: [],
      intents: [
        {
          id: "lead",
          kind: "setup",
          entry_priority: 100,
          entry_when: [
            { field: "plan.flag.ignition", op: "==", value: false },
            { field: "self.active.energy", op: "==", value: 0 },
          ],
          ...(horizonMin !== undefined ? { horizon: { min: horizonMin, max: 7 } } : { horizon: { max: 7 } }),
          fail_when: [{ field: "self.active.energy", op: ">=", value: 1 }],
          next: [{ condition: [{ field: "plan.flag.ignition", op: "==", value: true }], to: "second_beat", priority: 100 }],
          rules: [],
        },
        {
          id: "second_beat",
          kind: "pivot",
          entry_priority: 90,
          entry_when: [
            { field: "plan.flag.ignition", op: "==", value: true },
            { field: "self.active.energy", op: "==", value: 1 },
          ],
          rules: [],
        },
      ],
    }
  }

  function runStep(plan: MeshPlanInput, slot: ReturnType<typeof emptyIntentSlot>, flags: { ignition: boolean; energy: number }): MeshTraceEntry {
    const index = buildIntentIndex(plan.intents)!
    const evalCond = (c: { field: string; op: string; value: unknown }): boolean => {
      const actual = c.field === "plan.flag.ignition" ? flags.ignition : flags.energy
      if (c.op === "==") return actual === c.value
      if (c.op === ">=") return Number(actual) >= Number(c.value)
      return false
    }
    const res = stepIntent({
      index,
      slot,
      evalAll: (when) => (when ?? []).every((c) => evalCond(c as { field: string; op: string; value: unknown })),
      evalAny: (when) => (when ?? []).some((c) => evalCond(c as { field: string; op: string; value: unknown })),
    })
    return {
      matchedRuleKey: null,
      intent: { id: res.activeIntentId, transition: res.transition, from: res.from, actions: slot.actionsSinceEntry },
      ...(res.verdict !== null ? { intentVerdict: res.verdict } : {}),
    }
  }

  it("仅显式边满足：fires=1、edgeChecks=1、checkFireRate=1、exitReentries=0", () => {
    const plan = makeLeadPlan()
    const slot = emptyIntentSlot()
    const e1 = runStep(plan, slot, { ignition: false, energy: 0 }) // entry lead
    slot.actionsSinceEntry = 1
    const e2 = runStep(plan, slot, { ignition: true, energy: 0 }) // edge lead -> second_beat
    const readout = aggregateMeshTraces(collectMeshStatics(plan), [[e1, e2]])
    const edge = readout.edges.find((e) => e.pairKey === "lead->second_beat")!
    expect(edge).toMatchObject({ fires: 1, edgeChecks: 1, checkFireRate: 1, exitReentries: 0 })
    expect(readout.exitReentries).toEqual([])
    expect(readout.checkFireRateNa).toBe(0)
  })

  it("仅退出满足（无重入）：fires=0、edgeChecks=0、checkFireRate=null（不适用）", () => {
    const plan = makeLeadPlan()
    const slot = emptyIntentSlot()
    const e1 = runStep(plan, slot, { ignition: false, energy: 0 }) // entry lead
    slot.actionsSinceEntry = 1
    const e2 = runStep(plan, slot, { ignition: false, energy: 1 }) // fail exit, no re-entry
    const readout = aggregateMeshTraces(collectMeshStatics(plan), [[e1, e2]])
    const edge = readout.edges.find((e) => e.pairKey === "lead->second_beat")!
    expect(edge).toMatchObject({ fires: 0, edgeChecks: 0, checkFireRate: null, exitReentries: 0 })
    expect(readout.checkFireRateNa).toBe(1)
    expect(readout.exitReentries).toEqual([])
  })

  it("双满足 + horizon.min 未设：Step A fail 退出后 Step C 同拍重入 second_beat（不计为显式边）", () => {
    const plan = makeLeadPlan()
    const slot = emptyIntentSlot()
    const e1 = runStep(plan, slot, { ignition: false, energy: 0 })
    slot.actionsSinceEntry = 1
    const e2 = runStep(plan, slot, { ignition: true, energy: 1 })
    expect(e2.intentVerdict).toEqual({ id: "lead", verdict: "fail" })
    expect(e2.intent).toMatchObject({ id: "second_beat", transition: "entry", from: null })
    const readout = aggregateMeshTraces(collectMeshStatics(plan), [[e1, e2]])
    const edge = readout.edges.find((e) => e.pairKey === "lead->second_beat")!
    expect(edge).toMatchObject({ fires: 0, edgeChecks: 0, checkFireRate: null, exitReentries: 1 })
    expect(readout.checkFireRateNa).toBe(1)
    expect(readout.exitReentries).toEqual([
      {
        pairKey: "lead->second_beat",
        from: "lead",
        to: "second_beat",
        count: 1,
        byVerdict: { success: 0, fail: 1, interrupt: 0, maxActions: 0 },
      },
    ])
  })

  it("双满足 + horizon.min=2（actions=1）：min 闸拦住 fail_when，Step B 显式边点火", () => {
    const plan = makeLeadPlan(2)
    const slot = emptyIntentSlot()
    const e1 = runStep(plan, slot, { ignition: false, energy: 0 })
    slot.actionsSinceEntry = 1
    const e2 = runStep(plan, slot, { ignition: true, energy: 1 })
    expect(e2.intentVerdict).toBeUndefined()
    expect(e2.intent).toMatchObject({ id: "second_beat", transition: "edge", from: "lead" })
    const readout = aggregateMeshTraces(collectMeshStatics(plan), [[e1, e2]])
    const edge = readout.edges.find((e) => e.pairKey === "lead->second_beat")!
    expect(edge).toMatchObject({ fires: 1, edgeChecks: 1, checkFireRate: 1, exitReentries: 0 })
    expect(readout.exitReentries).toEqual([])
    expect(readout.checkFireRateNa).toBe(0)
  })
})
