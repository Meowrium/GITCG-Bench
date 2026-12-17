// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * composite-expressibility 单测：
 * - `sets` / `setsTurn`（flag 写侧）→ 结构上不可复现（B 形态）；
 * - 规则数组序（新增规则插在头部/中间）→ 不可复现（A 形态）；
 * - priority 不可派生（中点在整数上对不上）；
 * - 由 ops 构造的候选 → 可复现且 merged planId == candidate planId（C_min 形态）；
 * - 真实产物（output/ 下 B/A 冻结计划）存在时，直接断言 B 的 sets 阻断、A 的数组序阻断。
 */

import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  compositeCandidateReproductionOf,
  compositeExpressibilityOf,
  formatCompositeBlockerOf,
} from "./composite-expressibility.js"
import type { GamePlanV1 } from "./game-plan-v1.js"
import { applyPlanPatch, type PlanPatchOp } from "./plan-patch.js"
import { computePlanId, stableStringify } from "./validate.js"

const GI_ROOT = join(import.meta.dirname, "..", "..", "..")

function planOf(over: Record<string, unknown> = {}): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "000000000000",
    parentPlanId: null,
    createdAt: "2026-11-04T00:00:00.000Z",
    author: { kind: "reflect", model: "test" },
    context: { deckCode: "FZDhyUANABBB0WENCGFgOIYNCaBx9DAPE0AB9jMQE4ExCFcTC7HwO78YDKFAisQQDLAA", opponent: { kind: "unknown_deck" }, gameVersion: "v4.8.0" },
    predictions: { winRateEstimate: 0.5, expectedRounds: 7, confidence: 0.4, keyThreats: ["a", "b"] },
    opening: {
      chooseActive: [{ characterDefId: 1305, reason: "open Xiaogong" }],
      mulligan: [{ keep: { cardDefId: 322009 }, reason: "keep Chang" }],
      reroll: [{ when: [{ field: "self.active.defId", op: "==", value: 1305 }], keepElements: ["pyro", "omni"], minKeep: 4, reason: "keep pyro" }],
    },
    phases: [],
    rules: [
      { priority: 1, when: [{ field: "round", op: ">=", value: 1 }], then: { action_case: "useSkill", kills: true }, reason: "kill now" },
      { priority: 2, when: [{ field: "self.active.energy", op: ">=", value: "$self.active.maxEnergy" }], then: { action_case: "useSkill", skill_type: "burst" }, reason: "burst when full" },
      { priority: 3, when: [{ field: "dice.total", op: "==", value: 0 }], then: { action_case: "playCard", card_def_id: 330002 }, reason: "refill dice" },
    ],
    fallback: { policy: "conservative" },
    ...over,
  } as unknown as GamePlanV1
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function withRules(plan: GamePlanV1, rules: unknown[]): GamePlanV1 {
  return { ...clone(plan), rules } as unknown as GamePlanV1
}

/** 用 ops 派生候选（不跑 finalize；planId 显式重算） */
function candidateFromOps(base: GamePlanV1, ops: PlanPatchOp[], predictions?: GamePlanV1["predictions"]): GamePlanV1 {
  const applied = applyPlanPatch(base, { ops } as never)
  if (!applied.ok) throw new Error(applied.errors.join(" | "))
  const candidate = clone(applied.plan)
  if (predictions !== undefined) candidate.predictions = predictions
  candidate.parentPlanId = base.planId
  candidate.planId = computePlanId(candidate)
  return candidate
}

describe("compositeExpressibilityOf：不可表达的写侧 / 顺序", () => {
  it("rules[].sets（flag 写侧）⇒ sets-writer 阻断（B 形态）", () => {
    const base = planOf()
    const candidate = withRules(base, [
      { ...(base.rules[0] as unknown as Record<string, unknown>) },
      { ...(base.rules[1] as unknown as Record<string, unknown>), sets: ["yelan_burst"] },
      { ...(base.rules[2] as unknown as Record<string, unknown>) },
    ])
    const ex = compositeExpressibilityOf(base, candidate)
    expect(ex.ok).toBe(false)
    expect(ex.blockers.map((b) => b.code)).toContain("sets-writer")
    expect(ex.blockers.some((b) => b.path === "rules[2].sets")).toBe(true)
    expect(ex.blockers.map(formatCompositeBlockerOf).join("\n")).toContain("cannot be expressed")
  })

  it("新增规则插在数组头部（A 形态）⇒ rule-array-order 阻断", () => {
    const base = planOf({ rules: [
      { priority: 11, when: [{ field: "round", op: ">=", value: 1 }], then: { action_case: "useSkill", kills: true }, reason: "r11" },
      { priority: 12, when: [{ field: "round", op: ">=", value: 2 }], then: { action_case: "useSkill", skill_type: "burst" }, reason: "r12" },
      { priority: 13, when: [{ field: "dice.total", op: "==", value: 0 }], then: { action_case: "playCard", card_def_id: 330002 }, reason: "r13" },
    ] })
    const candidate = withRules(base, [
      { priority: 5, when: [{ field: "round", op: ">=", value: 1 }], then: { action_case: "useSkill", kills: true }, reason: "r5" },
      ...(base.rules as unknown as Record<string, unknown>[]),
    ])
    const ex = compositeExpressibilityOf(base, candidate)
    expect(ex.ok).toBe(false)
    expect(ex.blockers.map((b) => b.code)).toContain("rule-array-order")
    expect(ex.blockers.find((b) => b.code === "rule-array-order")?.message).toContain("appended")
  })

  it("中点在整数上派生不出目标 priority ⇒ priority-not-derivable", () => {
    const base = planOf({ rules: [
      { priority: 1, when: [{ field: "round", op: ">=", value: 1 }], then: { action_case: "useSkill", kills: true }, reason: "r1" },
      { priority: 2, when: [{ field: "round", op: ">=", value: 2 }], then: { action_case: "useSkill", skill_type: "burst" }, reason: "r2" },
      { priority: 10, when: [{ field: "dice.total", op: "==", value: 0 }], then: { action_case: "playCard", card_def_id: 330002 }, reason: "r10" },
    ] })
    const candidate = withRules(base, [
      ...(base.rules as unknown as Record<string, unknown>[]).slice(0, 2),
      { priority: 5, when: [{ field: "dice.total", op: ">=", value: 3 }], then: { action_case: "useSkill", skill_type: "normal_attack" }, reason: "r5" },
      (base.rules as unknown as Record<string, unknown>[])[2],
    ])
    const ex = compositeExpressibilityOf(base, candidate)
    expect(ex.ok).toBe(false)
    expect(ex.blockers.map((b) => b.code)).toContain("priority-not-derivable")
  })

  it("base[5,10] → cand[10,4]（删 5 + 新增 4 start）：add-first 顺序可派生并复现", () => {
    const rule = (priority: number): Record<string, unknown> => ({
      priority,
      when: [{ field: "round", op: ">=", value: 1 }],
      then: { action_case: "useSkill", skill_type: "normal_attack" },
      reason: `r${priority}`,
    })
    const base = planOf({ rules: [rule(5), rule(10)] })
    const candidate = withRules(base, [rule(10), rule(4)])
    candidate.planId = computePlanId(candidate)
    const ex = compositeExpressibilityOf(base, candidate)
    expect(ex.blockers).toEqual([])
    // 先 add（链仍含待删的 5，start=4），再 remove 5
    expect(ex.ops.map((op) => op.op)).toEqual(["add", "remove"])
    const reproduction = compositeCandidateReproductionOf(base, candidate)
    expect(reproduction.reproduced).toBe(true)
  })

  it("base[5,10] → cand[10,9]（删 5 + 新增 9 start）：remove-first 顺序可派生并复现", () => {
    const rule = (priority: number): Record<string, unknown> => ({
      priority,
      when: [{ field: "round", op: ">=", value: 1 }],
      then: { action_case: "useSkill", skill_type: "normal_attack" },
      reason: `r${priority}`,
    })
    const base = planOf({ rules: [rule(5), rule(10)] })
    const candidate = withRules(base, [rule(10), rule(9)])
    candidate.planId = computePlanId(candidate)
    const ex = compositeExpressibilityOf(base, candidate)
    expect(ex.blockers).toEqual([])
    // 先 remove 5（链剩 [10]，start=9），再 add
    expect(ex.ops.map((op) => op.op)).toEqual(["remove", "add"])
    expect(compositeCandidateReproductionOf(base, candidate).reproduced).toBe(true)
  })

  it("base[5,10] → cand[4,10]（数组头部新增）：阻断点是数组序，不是 priority 派生", () => {
    const rule = (priority: number): Record<string, unknown> => ({
      priority,
      when: [{ field: "round", op: ">=", value: 1 }],
      then: { action_case: "useSkill", skill_type: "normal_attack" },
      reason: `r${priority}`,
    })
    const base = planOf({ rules: [rule(5), rule(10)] })
    const candidate = withRules(base, [rule(4), rule(10)])
    candidate.planId = computePlanId(candidate)
    const ex = compositeExpressibilityOf(base, candidate)
    expect(ex.blockers.map((b) => b.code)).toContain("rule-array-order")
    expect(ex.blockers.map((b) => b.code)).not.toContain("priority-not-derivable")
  })

  it("候选删掉规则的 when ⇒ rule-key-removed（不能删键）", () => {
    const base = planOf()
    const rules = clone(base.rules) as unknown as Record<string, unknown>[]
    delete rules[1]!.when
    const candidate = withRules(base, rules)
    const ex = compositeExpressibilityOf(base, candidate)
    expect(ex.blockers.map((b) => b.code)).toContain("rule-key-removed")
  })

  it("候选删掉 predictions 的键 ⇒ predictions-not-expressible（浅合并不能删）", () => {
    const base = planOf()
    const candidate = { ...clone(base), predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.4 } } as unknown as GamePlanV1
    const ex = compositeExpressibilityOf(base, candidate)
    expect(ex.blockers.map((b) => b.code)).toContain("predictions-not-expressible")
  })
})

describe("compositeExpressibilityOf：由 ops 构造的候选可复现（C_min 形态）", () => {
  it("revise + add(end) + revise_opening + predictions ⇒ ok 且 merged planId == candidate planId", () => {
    const base = planOf()
    const ops: PlanPatchOp[] = [
      { op: "revise_opening", section: "chooseActive", entries: [{ characterDefId: 1209, reason: "open Yelan" }], reason: "open Yelan" },
      { op: "revise", ruleRef: "global:2", when: [{ field: "round", op: "<=", value: 2 }, { field: "self.active.defId", op: "==", value: 1209 }], then: { action_case: "useSkill", skill_type: "burst", skill_def_id: 12093 }, reason: "Yelan burst by T2" },
      { op: "add", scope: "global", position: "end", when: [{ field: "round", op: ">=", value: 2 }], then: { action_case: "switchActive", target: 1111 }, reason: "switch to Wriothesley" },
    ]
    const predictions = { winRateEstimate: 0.45, expectedRounds: 6, confidence: 0.35, keyThreats: ["x", "y"] }
    const candidate = candidateFromOps(base, ops, predictions as GamePlanV1["predictions"])
    const ex = compositeExpressibilityOf(base, candidate)
    expect(ex.blockers).toEqual([])
    expect(ex.ok).toBe(true)
    expect(ex.predictions).toEqual(predictions)
    const reproduction = compositeCandidateReproductionOf(base, candidate)
    expect(reproduction.reproduced).toBe(true)
    expect(reproduction.mergedPlanId).toBe(reproduction.candidatePlanId)
    expect(reproduction.contentResidual).toEqual([])
  })

  it("候选声明的 planId 与内容不符 ⇒ candidate-planid-stale", () => {
    const base = planOf()
    const candidate = { ...clone(base), rules: [...(clone(base.rules) as unknown[]), { priority: 4, when: [{ field: "dice.total", op: ">=", value: 3 }], then: { action_case: "useSkill", skill_type: "normal_attack" }, reason: "fallback attack" }] } as unknown as GamePlanV1
    candidate.planId = "ffffffffffff"
    const reproduction = compositeCandidateReproductionOf(base, candidate)
    expect(reproduction.reproduced).toBe(false)
    expect(reproduction.blockers.map((b) => b.code)).toContain("candidate-planid-stale")
  })
})

// ── 真实产物（存在才跑；output/ 不在版本控制里）──────────────────────────

const REAL_BASE_B = join(GI_ROOT, "output", "portfolio-lineage-20261026", "opponents", "7", "plans", "general.r0.json")
const REAL_BASE_A = join(GI_ROOT, "output", "portfolio-lineage-20261026", "portfolio", "plans", "general.r0.json")
const REAL_FROZEN_B = join(GI_ROOT, "output", "route-opening-composite-human-20261103", "frozen", "B.json")
const REAL_FROZEN_A = join(GI_ROOT, "output", "route-opening-composite-human-20261103", "frozen", "A.json")
const realArtifactsPresent = [REAL_BASE_B, REAL_BASE_A, REAL_FROZEN_B, REAL_FROZEN_A].every((p) => existsSync(p))

describe.skipIf(!realArtifactsPresent)("真实产物：B 的 sets 阻断 / A 的数组序阻断", () => {
  function readPlan(path: string): GamePlanV1 {
    return JSON.parse(readFileSync(path, "utf-8")) as GamePlanV1
  }

  it("B frozen 2106a021b7b7：唯一不可表达项是 rules[1].sets；删掉 sets 后内容可复现（planId 98995e91048e）", () => {
    const base = readPlan(REAL_BASE_B)
    const candidate = readPlan(REAL_FROZEN_B)
    const ex = compositeExpressibilityOf(base, candidate)
    expect(ex.ok).toBe(false)
    expect(ex.blockers.map((b) => b.code)).toEqual(["sets-writer"])
    expect(ex.blockers[0]?.path).toContain(".sets")
    expect(ex.ops.length).toBe(22)

    const stripped = clone(candidate)
    for (const rule of stripped.rules) if ((rule as { priority?: number }).priority === 2) delete (rule as { sets?: unknown }).sets
    stripped.planId = computePlanId(stripped)
    const reproduction = compositeCandidateReproductionOf(base, stripped)
    expect(reproduction.reproduced).toBe(true)
    expect(reproduction.mergedPlanId).toBe("98995e91048e")
  })

  it("A frozen 34aa6907a07c：新增规则插在数组头部 ⇒ rule-array-order 阻断", () => {
    const base = readPlan(REAL_BASE_A)
    const candidate = readPlan(REAL_FROZEN_A)
    const ex = compositeExpressibilityOf(base, candidate)
    expect(ex.ok).toBe(false)
    expect(ex.blockers.map((b) => b.code)).toContain("rule-array-order")
    expect(ex.blockers.some((b) => b.code === "sets-writer")).toBe(false)
  })

  it("两份候选的 version 判别键相同（V1）且规则内容 diff 非空", () => {
    const base = readPlan(REAL_BASE_B)
    const candidate = readPlan(REAL_FROZEN_B)
    expect((base as { version?: unknown }).version).toBe((candidate as { version?: unknown }).version)
    expect(stableStringify(base.rules)).not.toBe(stableStringify(candidate.rules))
  })
})

describe("compositeExpressibilityOf：GamePlanV2 意图网复现与阻断", () => {
  function v2PlanOf(over: Record<string, unknown> = {}): GamePlanV1 {
    return planOf({
      version: "GamePlanV2",
      intents: [
        {
          id: "setup_1305",
          kind: "setup",
          label: "Setup Yoimiya",
          entry_priority: 10,
          entry_when: [{ field: "round", op: "==", value: 1 }],
          horizon: { min: 1, max: 2 },
          rules: [
            { priority: 1, when: [{ field: "dice.pyro+omni", op: ">=", value: 3 }], then: { action_case: "useSkill", skill_def_id: 13052 }, reason: "Niwabi" },
            { priority: 2, when: [{ field: "dice.total", op: ">=", value: 3 }], then: { action_case: "useSkill", skill_type: "normal_attack" }, reason: "NA" },
          ],
          next: [
            { to: "legacy_finish", priority: 1, condition: [{ field: "self.active.energy", op: ">=", value: 2 }], reason: "old transition" },
          ],
        },
        {
          id: "legacy_finish",
          kind: "burst",
          entry_priority: 5,
          entry_when: [{ field: "self.active.energy", op: ">=", value: 2 }],
          rules: [
            { priority: 1, when: [], then: { action_case: "useSkill", skill_type: "burst" }, reason: "burst" },
          ],
        },
      ],
      ...over,
    })
  }

  it("V2 整包（opening + global + revise_intent + intent 局部规则增删改 + remove_intent + add_intent）⇒ ok 且 merged planId == candidate planId", () => {
    const base = v2PlanOf()
    const ops: PlanPatchOp[] = [
      { op: "revise_opening", section: "chooseActive", entries: [{ characterDefId: 1209, reason: "open Yelan" }], reason: "open Yelan" },
      { op: "revise", ruleRef: "global:2", when: [{ field: "round", op: "<=", value: 3 }], then: { action_case: "useSkill", skill_type: "burst" }, reason: "early burst" },
      { op: "revise_intent", intentRef: "setup_1305", label: "Setup Yelan-Yoimiya", entry_priority: 12, horizon: { min: 1, max: 3 }, reason: "update setup metadata" },
      { op: "revise", ruleRef: "intent:setup_1305:global:1", when: [{ field: "dice.hydro+omni", op: ">=", value: 3 }], then: { action_case: "useSkill", skill_def_id: 12092 }, reason: "Yelan E" },
      { op: "remove", ruleRef: "intent:setup_1305:global:2", reason: "drop NA rule" },
      { op: "add", scope: "global", intentRef: "setup_1305", position: "end", when: [{ field: "dice.total", op: ">=", value: 1 }], then: { action_case: "switchActive", target: 1305 }, reason: "switch to Yoimiya" },
      { op: "remove_intent", intentRef: "legacy_finish", inEdges: "remove", reason: "drop legacy closer" },
      {
        op: "add_intent",
        position: "end",
        intent: {
          id: "yelan_burst",
          kind: "burst",
          entry_priority: 20,
          entry_when: [{ field: "self.active.energy", op: ">=", value: 2 }],
          rules: [{ priority: 1, when: [], then: { action_case: "useSkill", skill_def_id: 12093 }, reason: "Exquisite Throw" }],
        } as never,
        reason: "add Yelan burst closer",
      },
    ]
    const candidate = candidateFromOps(base, ops)
    const ex = compositeExpressibilityOf(base, candidate)
    expect(ex.blockers).toEqual([])
    expect(ex.ok).toBe(true)
    const reproduction = compositeCandidateReproductionOf(base, candidate)
    expect(reproduction.reproduced).toBe(true)
    expect(reproduction.mergedPlanId).toBe(reproduction.candidatePlanId)
    expect(reproduction.contentResidual).toEqual([])
  })

  it("V1 计划企图带入 intents ⇒ field-not-expressible @ intents", () => {
    const base = planOf()
    const candidate = v2PlanOf({ version: "GamePlanV1" })
    const ex = compositeExpressibilityOf(base, candidate)
    expect(ex.ok).toBe(false)
    expect(ex.blockers.some((b) => b.code === "field-not-expressible" && b.path === "intents")).toBe(true)
  })

  it("V2 计划把新增 intent 插在既有 intent 之前（数组重排）⇒ field-not-expressible @ intents", () => {
    const base = v2PlanOf()
    const candidate = clone(base) as unknown as { intents: Array<{ id: string }>; planId: string }
    candidate.intents.unshift({
      id: "new_first",
      kind: "setup",
      entry_priority: 30,
      entry_when: [{ field: "round", op: "==", value: 1 }],
      rules: [{ priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "end" }],
    } as never)
    candidate.planId = computePlanId(candidate as never)
    const ex = compositeExpressibilityOf(base, candidate as never)
    expect(ex.ok).toBe(false)
    expect(ex.blockers.some((b) => b.code === "field-not-expressible" && b.path === "intents")).toBe(true)
  })
})
