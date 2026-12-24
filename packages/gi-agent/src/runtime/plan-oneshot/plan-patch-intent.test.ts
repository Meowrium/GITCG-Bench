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
 * plan-patch 意图层 op 测试（P3 交付物 ③，设计 §7.2）：
 * 每个新 op / 扩权目标都有 **合并 / 拒收 / 回放核验** 三态：
 * - 合并：树形状正确（整字段替换、位置语义、出/入边处理）；
 * - 拒收：`intentRef` 不存在、重复 id、边不闭合（#2）、同源边 priority 重复（#3）、
 *   entry_priority 重复（#5）、`remove_intent` 未处理入边 —— 全部整批拒绝、不部分应用；
 * - 回放核验：合并后的树经 `replayChainPlan`（与执行期同一意图状态机）跑出的命中键面
 *   确实反映了这次意图层改动（不是静默无效），且 `verifyPatchAssertions` 对无 ruleRef
 *   的意图层 op 不产生规则级断言（它们的机械判据在 mesh claim 通道）。
 */

import { describe, expect, it } from "vitest"
import getData from "@gi-tcg/data"
import { CURRENT_VERSION } from "@gi-tcg/core"
import { applyPlanPatch, parsePlanPatchCommand, type PlanPatchApplyResult, type PlanPatchPortfolioApplyResult } from "./plan-patch.js"
import { replayChainPlan, verifyPatchAssertions, type ReplayCorpus } from "./plan-replay.js"
import type { GamePlanV1, WhenConditionV1 } from "./game-plan-v1.js"
import type { AfterExhaustedV2, GamePlanV2, PlanIntentV2, PlanScriptV2, ScriptStepV2 } from "./game-plan-v2.js"

const gameData = getData(CURRENT_VERSION)

/** 玩家视角 state 最小构造（与 plan-replay.test.ts 的 fixture 同形；roundNumber=3 命中 `round` 闸） */
function state(): unknown {
  const mkChar = (defId: number, hp: number, id: number) => ({ id, definitionId: defId, health: hp, maxHealth: 10, energy: 0, maxEnergy: 2, aura: 0, defeated: false })
  return {
    roundNumber: 3,
    currentTurn: 1,
    player: [
      {
        activeCharacterId: -1,
        character: [mkChar(1605, 10, -1), mkChar(1309, 10, -2), mkChar(1602, 12, -3)],
        dice: [6, 6, 8, 3, 3],
        handCard: [],
        summon: [],
        support: [],
        combatStatus: [],
        declaredEnd: false,
        initiativeSkill: [],
        legendUsed: false,
        pileCard: [],
      },
      {
        activeCharacterId: -4,
        character: [mkChar(2301, 6, -4), mkChar(2302, 8, -5), mkChar(2303, 8, -6)],
        dice: [1, 1, 2],
        handCard: [{ definitionId: 330002, id: -100 }],
        summon: [],
        support: [],
        combatStatus: [],
        declaredEnd: false,
        initiativeSkill: [],
        legendUsed: false,
        pileCard: [],
      },
    ],
  }
}

/** 3 个决策点的合成语料（同 state ⇒ 每点都是「同一起手」） */
function corpus(count = 3): ReplayCorpus {
  return {
    side: 0,
    gameCount: 1,
    hasEval: false,
    points: Array.from({ length: count }, (_, i) => ({ game: "game-0001", seq: i, round: 3, turn: 1, state: state() as never })),
  }
}

/** V2 fixture：a → b 一条声明边 + 全局 floor 规则（priority 30） */
function baseV2(intents?: PlanIntentV2[]): GamePlanV2 {
  const v1: Omit<GamePlanV1, "version"> = {
    planId: "aaaaaaaaaaaa",
    parentPlanId: null,
    createdAt: "2026-08-30T00:00:00Z",
    author: "test",
    context: { deckCode: "ABC", opponent: { kind: "mirror" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 7, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules: [{ priority: 30, then: { action_case: "declareEnd" }, reason: "floor" }],
    fallback: { policy: "conservative" },
  }
  return { ...v1, version: "GamePlanV2", intents: intents ?? mesh() }
}

function mesh(): PlanIntentV2[] {
  return [
    {
      id: "a",
      kind: "setup",
      entry_priority: 10,
      entry_when: [{ field: "round", op: "<=", value: 3 } satisfies WhenConditionV1],
      rules: [{ priority: 1, when: [], then: { action_case: "elementalTuning" }, reason: "a local" }],
      next: [{ to: "b", priority: 1, condition: [{ field: "round", op: ">=", value: 3 } satisfies WhenConditionV1] }],
    },
    {
      id: "b",
      kind: "burst",
      entry_priority: 5,
      entry_when: [{ field: "round", op: ">=", value: 3 } satisfies WhenConditionV1],
      rules: [{ priority: 2, when: [], then: { action_case: "declareEnd" }, reason: "b local" }],
    },
  ]
}

function run(plan: GamePlanV2, ops: unknown[]): PlanPatchApplyResult {
  const parsed = parsePlanPatchCommand({ ops })
  if (!parsed.ok) return { ok: false, errors: parsed.errors }
  return applyPlanPatch(plan as unknown as GamePlanV1, parsed.cmd)
}

const keysOf = (plan: GamePlanV2): (string | null)[] =>
  replayChainPlan({ general: plan as unknown as GamePlanV1 }, corpus(), gameData).pointKeys ?? []

/** 意图层 op 的三态共用断言：合并后的树仍是可回放的 V2 树 */
function mergedIntents(result: PlanPatchApplyResult): PlanIntentV2[] {
  if (!result.ok) throw new Error(`merge failed: ${result.errors.join("; ")}`)
  return ((result.plan as unknown as GamePlanV2).intents ?? [])
}

describe("opt-in V4 tactical patches", () => {
  const flags = { evolutionV3: true, evolutionV4: true }
  const cond = (field: string, value: unknown) => [{ field, op: "==", value }]
  const create = [
    { op: "revise_opening", section: "reroll", entries: [{ buckets: [{ kind: "element", element: "cryo", count: "2", priority: "1" }], intentIds: "a", keepOmni: false, minKeep: "1", when: cond("opponent.nextActive.hp", "4"), reason: "burst" }], reason: "use burst dice" },
    { op: "revise_on_defeat_choose_active", entries: [{ targetDefId: "1605", when: cond("opponent.active.frozen", true), reason: "recover" }], reason: "change forced replacement" },
    { op: "revise_hand_policy", handPolicy: { protect: { cardDefId: "330002", priority: "2", lastRound: "4", when: cond("opponent.characters.withAura.cryo.count", "1") } }, reason: "save combo" },
    { op: "revise_intent", intentRef: "a", phaseClass: "opening", allowEarlyEndForInitiative: true, handPolicy: { latePlayMaxRound: { cardDefId: "330002", round: "3" } }, entry_when: cond("opponent.nextActive.hp", "7"), success_when: cond("endPhase.ifBothEndNow.opponent.active.projectedHp", "0"), reason: "stage plan" },
  ]
  const parse = (ops: unknown[]) => {
    const r = parsePlanPatchCommand({ ops }, flags)
    if (!r.ok) throw new Error(r.errors.join("; "))
    return r.cmd
  }
  const tree = () => baseV2() as unknown as GamePlanV1

  it("replaces, updates, and removes fields without revising the input or unrelated intent rules", () => {
    const input = tree()
    const cmd = parse(create)
    const r = applyPlanPatch(input, cmd, flags)
    if (!r.ok) throw new Error(r.errors.join("; "))
    expect(r.plan.opening.reroll).toMatchObject([{ buckets: [{ count: 2, priority: 1 }], keepOmni: false, intentIds: ["a"], minKeep: 1, when: cond("opponent.nextActive.hp", 4) }])
    expect(r.plan.onDefeatChooseActive).toMatchObject([{ targetDefId: 1605, when: cond("opponent.active.frozen", true) }])
    expect(r.plan.handPolicy).toEqual({ protect: [{ cardDefId: 330002, priority: 2, lastRound: 4, when: cond("opponent.characters.withAura.cryo.count", 1) }] })
    const a = mergedIntents(r)[0]!
    expect(a).toMatchObject({ phaseClass: "opening", allowEarlyEndForInitiative: true, handPolicy: { latePlayMaxRound: [{ cardDefId: 330002, round: 3 }] }, entry_when: cond("opponent.nextActive.hp", 7), success_when: cond("endPhase.ifBothEndNow.opponent.active.projectedHp", 0), rules: mesh()[0]!.rules })
    const update = applyPlanPatch(r.plan, parse([
      { op: "revise_intent", intentRef: "a", phaseClass: "close", allowEarlyEndForInitiative: false, reason: "now a closer" },
      { op: "revise_hand_policy", handPolicy: { preferDiscard: [{ cardDefId: 330002 }] }, reason: "component obsolete" },
    ]), flags)
    if (!update.ok) throw new Error(update.errors.join("; "))
    expect(update.plan.handPolicy).toEqual({ preferDiscard: [{ cardDefId: 330002 }] })
    expect(mergedIntents(update)[0]).toMatchObject({ phaseClass: "close", allowEarlyEndForInitiative: false, handPolicy: a.handPolicy })
    const removed = applyPlanPatch(update.plan, parse([
      { op: "revise_opening", section: "reroll", entries: null, reason: "restore unscoped roll" },
      { op: "revise_on_defeat_choose_active", entries: null, reason: "restore default replacement" },
      { op: "revise_hand_policy", handPolicy: null, reason: "remove top level policy" },
      { op: "revise_intent", intentRef: "a", phaseClass: null, handPolicy: null, allowEarlyEndForInitiative: null, reason: "remove annotations" },
    ]), flags)
    if (!removed.ok) throw new Error(removed.errors.join("; "))
    for (const k of ["handPolicy", "onDefeatChooseActive"]) expect(removed.plan).not.toHaveProperty(k)
    for (const k of ["allowEarlyEndForInitiative", "phaseClass", "handPolicy"]) expect(mergedIntents(removed)[0]).not.toHaveProperty(k)
    expect(removed.plan.opening.reroll).toEqual([])
    expect(input).toEqual(tree())
  })

  it("routes new ops to the nominated portfolio layer; raw validation never silently coerces numeric strings", () => {
    const parent = { general: tree(), singles: [{ label: "special", plan: tree() }] }
    expect(applyPlanPatch(parent, parse(create), flags).ok).toBe(false)
    const targeted = parse(create.map(op => ({ ...op, layer: "single:special" })))
    const r = applyPlanPatch(parent, targeted, flags)
    if (!r.ok) throw new Error(r.errors.join("; "))
    expect(r.touchedLayers).toEqual(["single:special"])
    expect(r.portfolio.general).toEqual(parent.general)
    expect(r.portfolio.singles[0]!.plan.onDefeatChooseActive?.[0]!.targetDefId).toBe(1605)
    expect(r.verdicts.map(v => v.ruleRef)).toContain("single:special:handPolicy")
    const raw = applyPlanPatch(tree(), parse([create[1]]), { ...flags, preserveRawFields: true })
    if (!raw.ok) throw new Error(raw.errors.join("; "))
    expect(raw.plan.onDefeatChooseActive?.[0]!.targetDefId).toBe("1605")
  })

  it("rejects new syntax at both legacy entry points; existing generic payload ops keep their contract", () => {
    const off = { evolutionV3: true }
    for (const op of create.slice(1)) {
      expect(parsePlanPatchCommand({ ops: [op] }, off).ok).toBe(false)
      expect(applyPlanPatch(tree(), parse([op]), off).ok).toBe(false)
    }
    expect(parsePlanPatchCommand({ ops: [create[0]] }, off).ok).toBe(true)
    for (const op of [
      { op: "revise_hand_policy", handPolicy: [] }, { op: "revise_on_defeat_choose_active", entries: {} },
      { op: "revise_intent", intentRef: "a", phaseClass: "middle" }, { op: "revise_intent", intentRef: "a", allowEarlyEndForInitiative: "true" },
    ]) expect(parsePlanPatchCommand({ ops: [{ ...op, reason: "check shape" }] }, flags).ok).toBe(false)
  })
})

describe("基线回放核验（三态测试的地基）", () => {
  it("基线键面 = a 局部规则 → b 局部规则（entry → edge → 停留）", () => {
    expect(keysOf(baseV2())).toEqual(["intent:a:global:1", "intent:b:global:2", "intent:b:global:2"])
  })
})

describe("revise_intent（整字段替换）", () => {
  it("合并：给谁换谁（entry_priority/kind/horizon/entry_when 整体替换，未给的键保持）", () => {
    const r = run(baseV2(), [{
      op: "revise_intent",
      intentRef: "a",
      entry_priority: 1000,
      kind: "convert",
      horizon: { min: 1, max: 2 },
      entry_when: [{ field: "round", op: ">=", value: 1 }],
      reason: "widen the entry window",
    }])
    const intents = mergedIntents(r)
    expect(intents[0]).toMatchObject({
      id: "a",
      kind: "convert",
      entry_priority: 1000,
      entry_when: [{ field: "round", op: ">=", value: 1 }],
      horizon: { min: 1, max: 2 },
    })
    // 未触及的键保持原值（rules / next）
    expect(intents[0].rules?.[0].priority).toBe(1)
    expect(intents[0].next?.[0].to).toBe("b")
    if (r.ok) {
      expect(r.verdicts[0]).toMatchObject({ ruleRef: "intent:a", verdict: "revise", source: "patch" })
      expect(r.verdicts[0].justification).toContain("patch:revise_intent")
    }
  })

  it("合并：null 清空可选键（label/kind/horizon），entry_priority 只换值不清空", () => {
    const withOptional: PlanIntentV2[] = mesh().map((i, idx) => idx === 0 ? { ...i, label: "opener" } : i)
    const r = run(baseV2(withOptional), [{
      op: "revise_intent",
      intentRef: "a",
      label: null,
      kind: null,
      reason: "drop the annotation",
    }])
    const a = mergedIntents(r)[0]
    expect("label" in a).toBe(false)
    expect("kind" in a).toBe(false)
    expect(a.entry_priority).toBe(10)
  })

  it("拒收：intentRef 不存在 / entry_priority 撞号（#5 结构腿）/ 无可编辑键（解析期）", () => {
    const ghost = run(baseV2(), [{ op: "revise_intent", intentRef: "ghost", entry_priority: 1, reason: "r" }])
    expect(ghost.ok).toBe(false)
    if (!ghost.ok) expect(ghost.errors[0]).toContain("does not exist in the current tree")

    const dup = run(baseV2(), [{ op: "revise_intent", intentRef: "a", entry_priority: 5, reason: "r" }])
    expect(dup.ok).toBe(false)
    if (!dup.ok) {
      expect(dup.errors[0]).toContain("post-merge intent validation failed")
      expect(dup.errors[0]).toContain("entry_priority is duplicated")
    }

    const empty = run(baseV2(), [{ op: "revise_intent", intentRef: "a", reason: "r" }])
    expect(empty.ok).toBe(false)
    if (!empty.ok) expect(empty.errors[0]).toContain("must provide at least one of")

    // 单树目标不接受 layer 键（旧语义零变化）
    const layered = run(baseV2(), [{ op: "revise_intent", intentRef: "a", layer: "general", entry_priority: 1, reason: "r" }])
    expect(layered.ok).toBe(false)
    if (!layered.ok) expect(layered.errors[0]).toContain("single-tree target does not accept the layer key")
  })

  it("回放核验：把 a 的入口闸改到恒假 ⇒ 入口仲裁交给 b（键面确实改变）", () => {
    const r = run(baseV2(), [{
      op: "revise_intent",
      intentRef: "a",
      entry_when: [{ field: "round", op: ">=", value: 99 }],
      reason: "the opener can no longer be entered",
    }])
    expect(keysOf({ ...baseV2(), intents: mergedIntents(r) } as GamePlanV2)).toEqual([
      "intent:b:global:2",
      "intent:b:global:2",
      "intent:b:global:2",
    ])
    // 优先级交换也是可见改动：b 提到 10 ⇒ 每一点都由 b 入主
    const r2 = run(baseV2(), [
      { op: "revise_intent", intentRef: "b", entry_priority: 10, reason: "up" },
      { op: "revise_intent", intentRef: "a", entry_priority: 1, reason: "down" },
    ])
    const merged = { ...baseV2(), intents: mergedIntents(r2) } as GamePlanV2
    expect(keysOf(merged)).toEqual(["intent:b:global:2", "intent:b:global:2", "intent:b:global:2"])
    // 意图层 op 无 ruleRef ⇒ 规则级反事实断言不产出行（其机械判据在 mesh claim 通道）
    const assertions = verifyPatchAssertions(r2.ok ? r2.appliedOps : [], corpus(), baseV2() as unknown as GamePlanV1, merged as unknown as GamePlanV1, gameData)
    expect(assertions).toEqual([])
  })
})

describe("add_intent", () => {
  const newIntent: PlanIntentV2 = {
    id: "c",
    kind: "convert",
    entry_priority: 20,
    entry_when: [{ field: "round", op: ">=", value: 3 }],
    rules: [{ priority: 3, when: [], then: { action_case: "useSkill", skill_type: "burst" }, reason: "c local" }],
  }

  it("合并：position=end（缺省）/ start / afterIntentRef 三形态 + verdict 键", () => {
    const end = mergedIntents(run(baseV2(), [{ op: "add_intent", intent: newIntent, reason: "r" }]))
    expect(end.map((i) => i.id)).toEqual(["a", "b", "c"])
    const start = mergedIntents(run(baseV2(), [{ op: "add_intent", position: "start", intent: newIntent, reason: "r" }]))
    expect(start.map((i) => i.id)).toEqual(["c", "a", "b"])
    const after = mergedIntents(run(baseV2(), [{ op: "add_intent", position: { afterIntentRef: "a" }, intent: newIntent, reason: "r" }]))
    expect(after.map((i) => i.id)).toEqual(["a", "c", "b"])
    const r = run(baseV2(), [{ op: "add_intent", intent: newIntent, reason: "r" }])
    if (r.ok) expect(r.verdicts[0]).toMatchObject({ ruleRef: "add_intent:c", verdict: "revise" })
  })

  it("拒收：id 已存在（预检 / 同命令第二 op 由结构腿兜） / 缺 entry_priority（解析期）/ position 锚点不存在 / next.to 不闭合（#2）", () => {
    const existing = run(baseV2(), [{ op: "add_intent", intent: { ...newIntent, id: "a" }, reason: "r" }])
    expect(existing.ok).toBe(false)
    if (!existing.ok) expect(existing.errors[0]).toContain("already exists in the current tree")

    const dup = run(baseV2(), [{ op: "add_intent", intent: newIntent, reason: "r" }, { op: "add_intent", intent: newIntent, reason: "r" }])
    expect(dup.ok).toBe(false)
    if (!dup.ok) expect(dup.errors[0]).toContain("post-merge intent validation failed")
    if (!dup.ok) expect(dup.errors[0]).toContain("id is duplicated")

    expect(parsePlanPatchCommand({ ops: [{ op: "add_intent", intent: { id: "c", rules: [] }, reason: "r" }] }).ok).toBe(false)
    expect(parsePlanPatchCommand({ ops: [{ op: "add_intent", intent: { entry_priority: 1, rules: [] }, reason: "r" }] }).ok).toBe(false)

    const anchor = run(baseV2(), [{ op: "add_intent", position: { afterIntentRef: "ghost" }, intent: newIntent, reason: "r" }])
    expect(anchor.ok).toBe(false)
    if (!anchor.ok) expect(anchor.errors[0]).toContain("afterIntentRef")

    const dangling = run(baseV2(), [{
      op: "add_intent",
      intent: { ...newIntent, next: [{ to: "ghost", priority: 1, condition: [] }] },
      reason: "r",
    }])
    expect(dangling.ok).toBe(false)
    if (!dangling.ok) expect(dangling.errors[0]).toContain("edge closure")
  })

  it("回放核验：新意图以最高 entry_priority 入主（键面 = c 的局部规则）", () => {
    const r = run(baseV2(), [{ op: "add_intent", intent: newIntent, reason: "r" }])
    const merged = { ...baseV2(), intents: mergedIntents(r) } as GamePlanV2
    expect(keysOf(merged)).toEqual(["intent:c:global:3", "intent:c:global:3", "intent:c:global:3"])
  })
})

describe("remove_intent（出边随删 + 入边必须显式处理）", () => {
  it("合并：删 a（其出边 a→b 随意图消失；b 无入边后仍可由入口进入）", () => {
    const r = run(baseV2(), [{ op: "remove_intent", intentRef: "a", reason: "drop the opener" }])
    const intents = mergedIntents(r)
    expect(intents.map((i) => i.id)).toEqual(["b"])
    if (r.ok) expect(r.verdicts[0]).toMatchObject({ ruleRef: "intent:a", verdict: "remove" })
  })

  it("拒收：有入边而未给 inEdges:\"remove\" ⇒ 明确拒收（防悬空 to）；inEdges:\"keep\" 同样拒收", () => {
    // b 被 a 指向 ⇒ 删 b 必须处理入边
    for (const op of [
      { op: "remove_intent", intentRef: "b", reason: "r" },
      { op: "remove_intent", intentRef: "b", inEdges: "keep", reason: "r" },
    ]) {
      const r = run(baseV2(), [op])
      expect(r.ok, JSON.stringify(op)).toBe(false)
      if (!r.ok) {
        expect(r.errors[0]).toContain("still has 1 inbound edge")
        expect(r.errors[0]).toContain("a->b@1")
        expect(r.errors[0]).toContain("inEdges:\"remove\"")
      }
    }
  })

  it("合并：inEdges:\"remove\" ⇒ 入边一并删除（闭合性保持），且能过结构腿", () => {
    const r = run(baseV2(), [{ op: "remove_intent", intentRef: "b", inEdges: "remove", reason: "drop the payoff window" }])
    const intents = mergedIntents(r)
    expect(intents.map((i) => i.id)).toEqual(["a"])
    expect(intents[0].next).toEqual([])
    if (r.ok) expect(r.verdicts[0].justification).toContain("dropped 1 inbound edge")
  })

  it("拒收：intentRef 不存在", () => {
    const r = run(baseV2(), [{ op: "remove_intent", intentRef: "ghost", reason: "r" }])
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors[0]).toContain("does not exist in the current tree")
  })

  it("回放核验：删 a 后 b 由入口直接进入（键面 a→b 变成 b 常驻）", () => {
    const r = run(baseV2(), [{ op: "remove_intent", intentRef: "a", reason: "r" }])
    const merged = { ...baseV2(), intents: mergedIntents(r) } as GamePlanV2
    expect(keysOf(merged)).toEqual(["intent:b:global:2", "intent:b:global:2", "intent:b:global:2"])
  })
})

describe("revise_edge（condition / to / priority 可编辑，闭合性与全序保持）", () => {
  it("合并：改 condition / priority / to（identity 变化后 verdict 键 = 新键）", () => {
    const withC = baseV2([...mesh(), { id: "c", entry_priority: 1, entry_when: [{ field: "round", op: ">=", value: 1 }], rules: [{ priority: 3, when: [], then: { action_case: "declareEnd" }, reason: "c" }] }])
    const r = run(withC, [{
      op: "revise_edge",
      from: "a",
      edge: { to: "b", priority: 1 },
      to: "c",
      priority: 50,
      condition: [{ field: "round", op: ">=", value: 99 }],
      reason: "repoint the edge",
    }])
    const a = mergedIntents(r)[0]
    expect(a.next).toEqual([{ to: "c", priority: 50, condition: [{ field: "round", op: ">=", value: 99 }] }])
    if (r.ok) {
      expect(r.verdicts[0].ruleRef).toBe("edge:a->c@50")
      expect(r.verdicts[0].justification).toContain("a -> b @1 → a -> c @50")
    }
  })

  it("拒收：定位键不存在 / 新 to 未声明（闭合性 #2）/ 同源 priority 撞号（#3）", () => {
    const miss = run(baseV2(), [{ op: "revise_edge", from: "a", edge: { to: "b", priority: 9 }, priority: 3, reason: "r" }])
    expect(miss.ok).toBe(false)
    if (!miss.ok) expect(miss.errors[0]).toContain("revise_edge.edge a -> b @9 does not exist in the current tree")

    const ghost = run(baseV2(), [{ op: "revise_edge", from: "a", edge: { to: "b", priority: 1 }, to: "ghost", reason: "r" }])
    expect(ghost.ok).toBe(false)
    if (!ghost.ok) expect(ghost.errors[0]).toContain("not a declared intent id")

    const twoEdges = baseV2([{ ...mesh()[0], next: [{ to: "b", priority: 1, condition: [] }, { to: "b", priority: 2, condition: [{ field: "round", op: ">=", value: 1 }] }] }, mesh()[1]])
    const dup = run(twoEdges, [{ op: "revise_edge", from: "a", edge: { to: "b", priority: 2 }, priority: 1, reason: "r" }])
    expect(dup.ok).toBe(false)
    if (!dup.ok) expect(dup.errors[0]).toContain("priority is duplicated")

    // 解析期：三个可编辑键一个都没给
    expect(parsePlanPatchCommand({ ops: [{ op: "revise_edge", from: "a", edge: { to: "b", priority: 1 }, reason: "r" }] }).ok).toBe(false)
    // 解析期：edge 定位键形状非法
    expect(parsePlanPatchCommand({ ops: [{ op: "revise_edge", from: "a", edge: { to: "b" }, priority: 2, reason: "r" }] }).ok).toBe(false)
  })

  it("回放核验：把 a→b 的 condition 改成恒假 ⇒ 不再点火，a 常驻", () => {
    const r = run(baseV2(), [{
      op: "revise_edge",
      from: "a",
      edge: { to: "b", priority: 1 },
      condition: [{ field: "round", op: ">=", value: 99 }],
      reason: "disable the transfer",
    }])
    const merged = { ...baseV2(), intents: mergedIntents(r) } as GamePlanV2
    expect(keysOf(merged)).toEqual(["intent:a:global:1", "intent:a:global:1", "intent:a:global:1"])
  })
})

describe("既有 revise/remove/add 的意图局部规则目标（ruleRef intent:<id>:global:<p>）", () => {
  it("合并：revise 换 then / remove 删规则 / add 以半分 priority 插入（position start）", () => {
    const revised = run(baseV2(), [{ op: "revise", ruleRef: "intent:a:global:1", then: { action_case: "declareEnd" }, reason: "r" }])
    const a1 = mergedIntents(revised)[0]
    expect(a1.rules?.[0].then).toEqual({ action_case: "declareEnd" })

    const removed = run(baseV2(), [{ op: "remove", ruleRef: "intent:a:global:1", reason: "r" }])
    expect(mergedIntents(removed)[0].rules).toEqual([])

    const added = run(baseV2(), [{ op: "add", intentRef: "a", position: "start", when: [], then: { action_case: "declareEnd" }, reason: "r" }])
    const rules = mergedIntents(added)[0].rules ?? []
    // 链序无语义（first-match 按 priority 升序）⇒ 断言 priority 集合而非数组顺序
    expect(rules.map((x) => x.priority).sort((x, y) => x - y)).toEqual([0, 1])
    if (added.ok) expect(added.verdicts[0].ruleRef).toBe("add:intent:a:global:0")
  })

  it("拒收：意图不存在 / 规则 priority 不在意图内 / add.intentRef 不存在 / add.position 跨意图", () => {
    const ghostIntent = run(baseV2(), [{ op: "revise", ruleRef: "intent:ghost:global:1", then: { action_case: "declareEnd" }, reason: "r" }])
    expect(ghostIntent.ok).toBe(false)
    if (!ghostIntent.ok) expect(ghostIntent.errors[0]).toContain("intent \"ghost\" does not exist")

    const ghostRule = run(baseV2(), [{ op: "remove", ruleRef: "intent:a:global:99", reason: "r" }])
    expect(ghostRule.ok).toBe(false)
    if (!ghostRule.ok) expect(ghostRule.errors[0]).toContain("does not exist in the current tree")

    const ghostAdd = run(baseV2(), [{ op: "add", intentRef: "ghost", when: [], then: { action_case: "declareEnd" }, reason: "r" }])
    expect(ghostAdd.ok).toBe(false)
    if (!ghostAdd.ok) expect(ghostAdd.errors[0]).toContain("add.intentRef")

    expect(parsePlanPatchCommand({ ops: [{ op: "add", intentRef: "a", position: { after: "intent:b:global:2" }, when: [], then: { action_case: "declareEnd" }, reason: "r" }] }).ok).toBe(false)
  })

  it("拒收：portfolio 目标下意图层键无层前缀、无法唯一定位 ⇒ 显式拒绝（单树专用）", () => {
    const target = { general: baseV2() as unknown as GamePlanV1, singles: [] }
    const parsed = parsePlanPatchCommand({ ops: [{ op: "remove", ruleRef: "intent:a:global:1", reason: "r" }] })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const r = applyPlanPatch(target, parsed.cmd)
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.errors[0]).toContain("single-tree only in P3")
      expect(r.errors[0]).toContain("revise_intent/add_intent/remove_intent/revise_edge with the layer key")
    }
  })

  it("回放核验：删掉 a 的局部规则后落到全局 floor（键面 = global:30）", () => {
    const r = run(baseV2(), [{ op: "remove", ruleRef: "intent:a:global:1", reason: "r" }])
    const merged = { ...baseV2(), intents: mergedIntents(r) } as GamePlanV2
    // a 无局部规则 ⇒ 该决策点落到全局 floor；点 2 仍由 a→b 边转移（edge 不依赖局部规则）
    expect(keysOf(merged)).toEqual(["global:30", "intent:b:global:2", "intent:b:global:2"])
  })
})

/** H4 门控用 V1 fixture：baseV2 去掉 version/intents（vi 树不得带 intents 键） */
function baseV1(): GamePlanV1 {
  const { version: _version, intents: _intents, ...rest } = baseV2()
  return { ...rest, version: "GamePlanV1" } as unknown as GamePlanV1
}

const INTENT_OPS_V1: unknown[] = [
  { op: "revise_intent", intentRef: "a", entry_priority: 11, reason: "r" },
  { op: "add_intent", intent: { id: "c", entry_priority: 1, rules: [{ priority: 1, then: { action_case: "declareEnd" }, reason: "r" }] }, reason: "r" },
  { op: "remove_intent", intentRef: "a", inEdges: "remove", reason: "r" },
  { op: "revise_edge", from: "a", edge: { to: "b", priority: 1 }, condition: [], reason: "r" },
  // 扩权目标：意图层 ruleRef 与 add.intentRef 同属意图层，V1 树同样拒收
  { op: "revise", ruleRef: "intent:a:global:1", when: [], reason: "r" },
  { op: "remove", ruleRef: "intent:a:global:1", reason: "r" },
  { op: "add", intentRef: "a", when: [], then: { action_case: "declareEnd" }, reason: "r" },
]

describe("H4 意图层版本门控：V1 树一律拒收（单树 + portfolio）", () => {
  it("单树 V1：七个意图层目标全部拒收，文案含「intent ops require a GamePlanV2 tree」", () => {
    for (const op of INTENT_OPS_V1) {
      const plan = baseV1()
      const parsed = parsePlanPatchCommand({ ops: [op] })
      expect(parsed.ok, JSON.stringify(op)).toBe(true)
      if (!parsed.ok) continue
      const r = applyPlanPatch(plan, parsed.cmd)
      expect(r.ok, JSON.stringify(op)).toBe(false)
      if (r.ok) continue
      const text = r.errors.join("\n")
      expect(text, JSON.stringify(op)).toContain("intent ops require a GamePlanV2 tree")
      expect(text, JSON.stringify(op)).toContain("GamePlanV1")
      // 拒收时不得给命令前的树加任何键（H10）
      expect(Object.keys(plan).includes("intents"), JSON.stringify(op)).toBe(false)
    }
  })

  it("portfolio V1 层：带 layer 键的意图 op 同样拒收，文案带层键", () => {
    const target = { general: baseV1(), singles: [] }
    const parsed = parsePlanPatchCommand({
      ops: [{ op: "revise_intent", layer: "general", intentRef: "a", entry_priority: 11, reason: "r" }],
    })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const r = applyPlanPatch(target, parsed.cmd)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.errors.join("\n")).toContain("intent ops require a GamePlanV2 tree")
    expect(r.errors.join("\n")).toContain("@general")
  })

  it("V2 树不受门控影响（同一 op 在 V2 上照常合并）", () => {
    const r = run(baseV2(), [{ op: "revise_intent", intentRef: "a", entry_priority: 11, reason: "r" }])
    expect(r.ok).toBe(true)
    if (r.ok) expect(mergedIntents(r).find((i) => i.id === "a")!.entry_priority).toBe(11)
  })
})

describe("H10 预检不得污染调用方计划对象（读路径不落写 intents）", () => {
  it("V1 树：被拒收的意图层 op 不新建 intents 键", () => {
    const plan = baseV1()
    const before = Object.keys(plan).sort().join(",")
    const r = applyPlanPatch(plan, { ops: [{ op: "remove", ruleRef: "intent:a:global:1", reason: "r" }] })
    expect(r.ok).toBe(false)
    expect(Object.keys(plan).sort().join(",")).toBe(before)
    expect("intents" in plan).toBe(false)
  })

  it("V2 树缺省 intents 键：被拒收的 revise_intent 不得给入参加键", () => {
    const plan = structuredClone(baseV2()) as GamePlanV2 & { intents?: PlanIntentV2[] }
    delete plan.intents
    const before = Object.keys(plan).sort().join(",")
    const r = applyPlanPatch(plan as unknown as GamePlanV1, { ops: [{ op: "revise_intent", intentRef: "ghost", entry_priority: 1, reason: "r" }] })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors[0]).toContain("does not exist in the current tree")
    expect(Object.keys(plan).sort().join(",")).toBe(before)
    expect("intents" in plan).toBe(false)
  })

  it("V2 树缺省 intents 键：成功的 add_intent 只在 clone 上落写（入参仍无 intents）", () => {
    const plan = structuredClone(baseV2()) as GamePlanV2 & { intents?: PlanIntentV2[] }
    delete plan.intents
    const before = Object.keys(plan).sort().join(",")
    const r = applyPlanPatch(plan as unknown as GamePlanV1, {
      ops: [{ op: "add_intent", intent: { id: "c", entry_priority: 1, rules: [{ priority: 1, then: { action_case: "declareEnd" }, reason: "r" }] }, reason: "r" }],
    })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(Object.keys(plan).sort().join(",")).toBe(before)
    expect("intents" in plan).toBe(false)
    expect(((r.plan as unknown as GamePlanV2).intents ?? []).map((i) => i.id)).toContain("c")
  })
})

describe("isSyntheticPatchRef 覆盖新合成键（P4 消融/回注白名单用）", () => {
  it("意图层合成 ref 被识别（含层前缀形态）", async () => {
    const { isSyntheticPatchRef } = await import("./plan-patch.js")
    for (const ref of ["intent:a", "add_intent:c", "edge:a->b@1", "general:intent:a", "single:hongniu:add_intent:c"]) {
      expect(isSyntheticPatchRef(ref), ref).toBe(true)
    }
    // 旧形态不回归
    expect(isSyntheticPatchRef("add:global:12.5")).toBe(true)
    expect(isSyntheticPatchRef("global:5")).toBe(false)
  })
})

// ── 方案 B P2：revise_script（整字段替换 script；ruleRef 寻址只在本 op 放行）──────
describe("revise_script（P2：整字段替换 + ruleRef 寻址 + 删除）", () => {
  const script = (steps: ScriptStepV2[], after?: AfterExhaustedV2): PlanScriptV2 =>
    ({ steps, ...(after !== undefined ? { after_exhausted: after } : {}) })
  const step = (over: Partial<ScriptStepV2> = {}): ScriptStepV2 =>
    ({ then: { action_case: "declareEnd" }, reason: "一步", ...over })

  it("intentRef 寻址：替换整个 script（新增 steps + after_exhausted）", () => {
    const r = run(baseV2(), [{
      op: "revise_script",
      intentRef: "a",
      script: script([step({ id: "s0", then: { action_case: "elementalTuning" } })], "restart"),
      reason: "加一条两段的线",
    }])
    const a = mergedIntents(r).find((i) => i.id === "a")!
    expect(a.script).toEqual({ steps: [{ id: "s0", then: { action_case: "elementalTuning" }, reason: "一步" }], after_exhausted: "restart" })
    // verdict 归因键 = 合成 ref（isSyntheticPatchRef 放行 `intent:` 前缀）
    expect(r.ok && r.verdicts?.[0]?.ruleRef).toContain("intent:a:script")
  })

  it("ruleRef 寻址（脚本步证据键）：命中已声明步 ⇒ 等价于 intentRef 寻址", () => {
    const base = baseV2()
    base.intents![0].script = script([step({ id: "s0" }), step({ id: "s1" })])
    const r = run(base, [{
      op: "revise_script",
      ruleRef: "intent:a:script:0",
      script: script([step({ id: "only" })]),
      reason: "按证据键重写",
    }])
    expect(mergedIntents(r).find((i) => i.id === "a")!.script?.steps).toHaveLength(1)
  })

  it("script: null ⇒ 删除该键（不做字段内部分应用）", () => {
    const base = baseV2()
    base.intents![0].script = script([step()])
    const r = run(base, [{ op: "revise_script", intentRef: "a", script: null, reason: "整条线删掉" }])
    expect(mergedIntents(r).find((i) => i.id === "a")).not.toHaveProperty("script")
  })

  it("拒收：都不给 / 都给 / ruleRef 形态非法 / 步序越界 / 意图不存在", () => {
    const base = baseV2()
    base.intents![0].script = script([step()])
    const cases: Array<[unknown, string]> = [
      [{ op: "revise_script", script: script([step()]), reason: "r" }, "requires exactly one target"],
      [{ op: "revise_script", intentRef: "a", ruleRef: "intent:a:script:0", script: script([step()]), reason: "r" }, "requires exactly one target"],
      [{ op: "revise_script", ruleRef: "global:5", script: script([step()]), reason: "r" }, "ruleRef is invalid"],
      [{ op: "revise_script", ruleRef: "intent:a:script:9", script: script([step()]), reason: "r" }, "does not exist in the current tree"],
      [{ op: "revise_script", intentRef: "ghost", script: script([step()]), reason: "r" }, "does not exist in the current tree"],
      [{ op: "revise_script", intentRef: "a", script: "nope", reason: "r" }, "script must be an object"],
      [{ op: "revise_script", intentRef: "a", reason: "r" }, "script is required"],
    ]
    for (const [op, needle] of cases) {
      const r = run(base, [op])
      expect(r.ok).toBe(false)
      expect(r.ok ? [] : r.errors.join(" | ")).toContain(needle)
    }
  })

  it("其它 patch 路径对脚本键保持 fail closed（revise/remove 不接受 intent:<id>:script:<k>）", () => {
    const base = baseV2()
    base.intents![0].script = script([step()])
    for (const op of [
      { op: "revise", ruleRef: "intent:a:script:0", reason: "r" },
      { op: "remove", ruleRef: "intent:a:script:0", reason: "r" },
    ]) {
      const r = run(base, [op])
      expect(r.ok).toBe(false)
      expect(r.ok ? [] : r.errors.join(" | ")).toContain("ruleRef is invalid")
    }
  })

  it("单树目标拒绝 layer 键；portfolio 目标必填 layer（与既有意图层 op 同纪律）", () => {
    const single = run(baseV2(), [{ op: "revise_script", intentRef: "a", layer: "general", script: script([step()]), reason: "r" }])
    expect(single.ok).toBe(false)
    expect(single.ok ? [] : single.errors.join(" | ")).toContain("single-tree target does not accept the layer key")
  })
})

// ── 方案 B P2：revise_script 的 portfolio 纪律（layer 必填 + 层内定位）──────────
describe("revise_script × portfolio（layer 必填；层内步序定位）", () => {
  const step = (over: Partial<ScriptStepV2> = {}): ScriptStepV2 =>
    ({ then: { action_case: "declareEnd" }, reason: "一步", ...over })
  const v2Tree = (label: string, script?: PlanScriptV2): GamePlanV2 => {
    const tree = baseV2()
    tree.planId = label === "general" ? "ge0000000001" : "si0000000001"
    if (script !== undefined) tree.intents![0].script = script as never
    return tree
  }
  const apply = (general: GamePlanV2, single: GamePlanV2, ops: unknown[]): PlanPatchPortfolioApplyResult => {
    const parsed = parsePlanPatchCommand({ ops })
    if (!parsed.ok) return { ok: false, errors: parsed.errors }
    return applyPlanPatch(
      { general: general as unknown as GamePlanV1, singles: [{ label: "hongniu", plan: single as unknown as GamePlanV1 }] },
      parsed.cmd,
    )
  }

  it("缺 layer ⇒ 拒收（与既有意图层 op 同纪律）；带 layer 命中该层树 ⇒ 合并", () => {
    const general = v2Tree("general")
    const single = v2Tree("single")
    const noLayer = apply(general, single, [{ op: "revise_script", intentRef: "a", script: { steps: [step()] }, reason: "r" }])
    expect(noLayer.ok).toBe(false)
    expect(noLayer.ok ? [] : noLayer.errors.join(" | ")).toContain("must provide the layer key")
    const withLayer = apply(general, single, [{ op: "revise_script", layer: "single:hongniu", intentRef: "a", script: { steps: [step({ id: "x" })] }, reason: "r" }])
    expect(withLayer.ok).toBe(true)
    if (!withLayer.ok) return
    const merged = withLayer.portfolio.singles[0].plan as unknown as GamePlanV2
    expect(merged.intents![0].script?.steps).toHaveLength(1)
    // general 层未触及 ⇒ 仍无 script
    expect((withLayer.portfolio.general as unknown as GamePlanV2).intents![0]).not.toHaveProperty("script")
  })

  it("ruleRef 寻址在层内定位：步序越界 / 层内无该意图 ⇒ 拒收", () => {
    const general = v2Tree("general")
    const single = v2Tree("single", { steps: [step({ id: "s0" })] })
    const bad = apply(general, single, [{ op: "revise_script", layer: "single:hongniu", ruleRef: "intent:a:script:5", script: { steps: [step()] }, reason: "r" }])
    expect(bad.ok).toBe(false)
    expect(bad.ok ? [] : bad.errors.join(" | ")).toContain("does not exist in layer")
    const ok = apply(general, single, [{ op: "revise_script", layer: "single:hongniu", ruleRef: "intent:a:script:0", script: { steps: [step({ id: "s1" }), step({ id: "s2" })] }, reason: "r" }])
    expect(ok.ok).toBe(true)
  })
})

// ── Phase 2 复合编辑 op：split_rule（意图局部目标）与 demote_to_intent（全局下沉）──

describe("split_rule 意图局部目标（Phase 2）", () => {
  it("合并：intent:a:global:1 原位拆成两条局部规则；子字段保留、reason 缺省继承；verdict 产出 intent 键", () => {
    const plan = baseV2()
    const snapshot = structuredClone(plan)
    const r = run(plan, [{
      op: "split_rule",
      ruleRef: "intent:a:global:1",
      children: [
        { priority: 1, when: [{ field: "round", op: "<=", value: 2 }], then: { action_case: "elementalTuning" }, reason: "早段" },
        { priority: 4, when: [{ field: "round", op: ">=", value: 3 }], then: { action_case: "declareEnd" }, sets: ["a_done"], setsTurn: ["turn_done"] },
      ],
      reason: "用 round 拆 a 的局部规则",
    }])
    const a = mergedIntents(r)[0]
    const rules = [...(a.rules ?? [])].sort((x, y) => x.priority - y.priority)
    expect(rules.map((x) => x.priority)).toEqual([1, 4])
    expect(rules[0].reason).toBe("早段")
    expect(rules[1].reason).toBe("用 round 拆 a 的局部规则")
    expect(rules[1].sets).toEqual(["a_done"])
    expect(rules[1].setsTurn).toEqual(["turn_done"])
    // 其它意图与全局 floor 原样
    expect(mergedIntents(r)[1].rules!.map((x) => x.priority)).toEqual([2])
    if (r.ok) {
      expect(r.verdicts[0]).toMatchObject({
        ruleRef: "intent:a:global:1",
        verdict: "revise",
        source: "patch",
        op: "split_rule",
        targetRef: "intent:a:global:1",
        producedRefs: ["intent:a:global:1", "intent:a:global:4"],
      })
      expect(r.verdicts[0].justification).toContain("intent:a:global:4")
      expect(r.appliedOps).toHaveLength(1)
    }
    expect(plan).toEqual(snapshot)
  })

  it("V2 全局目标（global:30）拆分不影响意图层；reflexRules 保留", () => {
    const plan = baseV2()
    plan.reflexRules = [{ priority: 99, when: [], then: { action_case: "declareEnd" }, reason: "Tier 0" }]
    const before = structuredClone(plan.reflexRules)
    const r = run(plan, [{
      op: "split_rule",
      ruleRef: "global:30",
      children: [
        { priority: 31, then: { action_case: "declareEnd" }, reason: "R1" },
        { priority: 32, then: { action_case: "declareEnd" }, reason: "R2" },
      ],
      reason: "按回合拆 floor",
    }])
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect((r.plan as unknown as GamePlanV2).reflexRules).toEqual(before)
    expect(r.verdicts[0].producedRefs).toEqual(["global:31", "global:32"])
    expect(mergedIntents(r).map((i) => i.id)).toEqual(["a", "b"])
  })

  it("拒收：intent 局部子规则带 insertBefore / V1 树门控 / 子 priority 与意图内其它规则撞号", () => {
    const insert = parsePlanPatchCommand({
      ops: [{
        op: "split_rule",
        ruleRef: "intent:a:global:1",
        children: [
          { priority: 3, then: { action_case: "declareEnd" }, insertBefore: "global:5" },
          { priority: 4, then: { action_case: "declareEnd" } },
        ],
        reason: "r",
      }],
    })
    expect(insert.ok).toBe(false)
    if (!insert.ok) expect(insert.errors.join("\n")).toContain("insertBefore is only supported on floor rules")

    const parsed = parsePlanPatchCommand({
      ops: [{
        op: "split_rule",
        ruleRef: "intent:a:global:1",
        children: [{ priority: 1, then: { action_case: "declareEnd" } }, { priority: 4, then: { action_case: "declareEnd" } }],
        reason: "r",
      }],
    })
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      const r = applyPlanPatch(baseV1(), parsed.cmd)
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.errors.join("\n")).toContain("intent ops require a GamePlanV2 tree")
    }

    const plan = baseV2()
    plan.intents![0].rules!.push({ priority: 6, when: [], then: { action_case: "declareEnd" }, reason: "a other" })
    const collide = run(plan, [{
      op: "split_rule",
      ruleRef: "intent:a:global:1",
      children: [{ priority: 1, then: { action_case: "declareEnd" } }, { priority: 6, then: { action_case: "declareEnd" } }],
      reason: "r",
    }])
    expect(collide.ok).toBe(false)
    if (!collide.ok) expect(collide.errors.join("\n")).toContain("collides with an existing rule")
  })

  it("portfolio：必须带层前缀（general:intent:...），产生带层键；裸意图键被拒", () => {
    const general = baseV2()
    general.planId = "ge0000000001"
    const single = baseV2()
    single.planId = "si0000000001"
    const target = {
      general: general as unknown as GamePlanV1,
      singles: [{ label: "hongniu", plan: single as unknown as GamePlanV1 }],
    }
    const parsed = parsePlanPatchCommand({
      ops: [{
        op: "split_rule",
        ruleRef: "general:intent:a:global:1",
        children: [{ priority: 1, then: { action_case: "declareEnd" } }, { priority: 4, then: { action_case: "declareEnd" } }],
        reason: "r",
      }],
    }, { evolutionV3: true })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const r = applyPlanPatch(target, parsed.cmd, { evolutionV3: true })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.touchedLayers).toEqual(["general"])
    expect(r.verdicts[0]).toMatchObject({
      ruleRef: "general:intent:a:global:1",
      producedRefs: ["general:intent:a:global:1", "general:intent:a:global:4"],
      op: "split_rule",
    })

    const bare = parsePlanPatchCommand({
      ops: [{
        op: "split_rule",
        ruleRef: "intent:a:global:1",
        children: [{ priority: 1, then: { action_case: "declareEnd" } }, { priority: 4, then: { action_case: "declareEnd" } }],
        reason: "r",
      }],
    })
    expect(bare.ok).toBe(true)
    if (bare.ok) {
      const rb = applyPlanPatch(target, bare.cmd)
      expect(rb.ok).toBe(false)
      if (!rb.ok) expect(rb.errors.join("\n")).toContain("single-tree only in P3")
    }
  })
})

describe("demote_to_intent（Phase 2：全局规则下沉到意图局部规则）", () => {
  const demote = (over: Record<string, unknown> = {}) => ({
    op: "demote_to_intent",
    ruleRef: "global:30",
    intentRefs: ["a", "b"],
    reason: "用意图状态解混叠",
    ...over,
  })

  it("move（默认）：全局规则删除，多个目标意图各得一条同 priority 局部规则；审计与 appliedOps", () => {
    const plan = baseV2()
    const snapshot = structuredClone(plan)
    const r = run(plan, [demote()])
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.plan.rules).toEqual([])
    const intents = (r.plan as unknown as GamePlanV2).intents!
    expect(intents.find((i) => i.id === "a")!.rules!.map((x) => x.priority).sort((x, y) => x - y)).toEqual([1, 30])
    expect(intents.find((i) => i.id === "b")!.rules!.map((x) => x.priority).sort((x, y) => x - y)).toEqual([2, 30])
    const moved = intents.find((i) => i.id === "a")!.rules!.find((x) => x.priority === 30)!
    expect(moved).toMatchObject({ then: { action_case: "declareEnd" }, reason: "floor" })
    expect(moved.when).toBeUndefined()
    expect(r.verdicts).toHaveLength(1)
    expect(r.verdicts[0]).toMatchObject({
      ruleRef: "global:30",
      verdict: "revise",
      source: "patch",
      op: "demote_to_intent",
      targetRef: "global:30",
      producedRefs: ["intent:a:global:30", "intent:b:global:30"],
    })
    expect(r.verdicts[0].justification).toContain("move")
    expect(r.appliedOps).toHaveLength(1)
    expect(r.appliedOps[0]).toMatchObject(demote())
    // 原树不变
    expect(plan).toEqual(snapshot)
    expect((plan as unknown as GamePlanV2).intents![0].rules!.map((x) => x.priority)).toEqual([1])
  })

  it("copy:true 保留全局；单目标别名 intentRef；copy:false 显式同 move", () => {
    const copied = run(baseV2(), [demote({ copy: true })])
    expect(copied.ok).toBe(true)
    if (copied.ok) {
      expect(copied.plan.rules.map((x) => x.priority)).toEqual([30])
      const intents = (copied.plan as unknown as GamePlanV2).intents!
      expect(intents[0].rules!.map((x) => x.priority).sort((x, y) => x - y)).toEqual([1, 30])
      expect(intents[1].rules!.map((x) => x.priority).sort((x, y) => x - y)).toEqual([2, 30])
      expect(copied.verdicts[0].justification).toContain("copy")
    }
    const single = run(baseV2(), [demote({ intentRef: "a", intentRefs: undefined })])
    expect(single.ok).toBe(true)
    if (single.ok) {
      const intents = (single.plan as unknown as GamePlanV2).intents!
      expect(intents[0].rules!.some((x) => x.priority === 30)).toBe(true)
      expect(intents[1].rules!.some((x) => x.priority === 30)).toBe(false)
      expect(single.verdicts[0].producedRefs).toEqual(["intent:a:global:30"])
    }
    const explicitMove = run(baseV2(), [demote({ copy: false, intentRef: undefined })])
    expect(explicitMove.ok).toBe(true)
    if (explicitMove.ok) expect(explicitMove.plan.rules).toEqual([])
  })

  it("priority 覆盖与额外 when 合取追加（确定）；未给时原 when/priority 原样保留", () => {
    const plan = baseV2()
    plan.rules[0].when = [{ field: "round", op: ">=", value: 2 }]
    const r = run(plan, [demote({ intentRefs: ["a"], priority: 7, when: [{ field: "round", op: "<=", value: 4 }] })])
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const rule = mergedIntents(r)[0].rules!.find((x) => x.priority === 7)!
    expect(rule.priority).toBe(7)
    expect(rule.when).toEqual([{ field: "round", op: ">=", value: 2 }, { field: "round", op: "<=", value: 4 }])
    expect(r.verdicts[0].producedRefs).toEqual(["intent:a:global:7"])
    expect(r.plan.rules).toEqual([])
    // 原规则未被改写
    expect(plan.rules[0].when).toEqual([{ field: "round", op: ">=", value: 2 }])
    // 未给 when/priority：原 priority 与原 when 原样保留
    const plain = run(plan, [demote({ intentRefs: ["b"] })])
    expect(plain.ok).toBe(true)
    if (!plain.ok) return
    const plainRule = mergedIntents(plain)[1].rules!.find((x) => x.priority === 30)!
    expect(plainRule.when).toEqual([{ field: "round", op: ">=", value: 2 }])
  })

  it("拒收：V1 树 / 非全局目标（phase、intent）/ 目标规则或意图不存在 / priority 撞号 / insertBefore / 参数形态非法", () => {
    const v1parsed = parsePlanPatchCommand({ ops: [demote()] })
    expect(v1parsed.ok).toBe(true)
    if (v1parsed.ok) {
      const r = applyPlanPatch(baseV1(), v1parsed.cmd)
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.errors.join("\n")).toContain("intent ops require a GamePlanV2 tree")
    }
    for (const ruleRef of ["phase:burst:10", "intent:a:global:1"]) {
      const r = run(baseV2(), [demote({ ruleRef })])
      expect(r.ok, ruleRef).toBe(false)
      if (!r.ok) expect(r.errors.join("\n"), ruleRef).toContain("is not a top-level global rules[] rule")
    }
    const missingRule = run(baseV2(), [demote({ ruleRef: "global:77" })])
    expect(missingRule.ok).toBe(false)
    if (!missingRule.ok) expect(missingRule.errors.join("\n")).toContain("global:77")
    const missingIntent = run(baseV2(), [demote({ intentRefs: ["a", "ghost"] })])
    expect(missingIntent.ok).toBe(false)
    if (!missingIntent.ok) expect(missingIntent.errors.join("\n")).toContain('intent "ghost" does not exist')
    const collision = run(baseV2(), [demote({ intentRefs: ["a"], priority: 1 })])
    expect(collision.ok).toBe(false)
    if (!collision.ok) expect(collision.errors.join("\n")).toContain("already exists in intent")
    const withInsert = baseV2()
    withInsert.rules[0].insertBefore = "global:5"
    const insert = run(withInsert, [demote({ intentRefs: ["a"] })])
    expect(insert.ok).toBe(false)
    if (!insert.ok) expect(insert.errors.join("\n")).toContain("carries insertBefore")

    const bad: Array<[unknown, string]> = [
      [{ op: "demote_to_intent", ruleRef: "global:30", reason: "r" }, "requires exactly one of intentRefs"],
      [{ op: "demote_to_intent", ruleRef: "global:30", intentRef: "a", intentRefs: ["b"], reason: "r" }, "requires exactly one of intentRefs"],
      [{ op: "demote_to_intent", ruleRef: "global:30", intentRefs: [], reason: "r" }, "intentRefs must be a non-empty array"],
      [{ op: "demote_to_intent", ruleRef: "global:30", intentRefs: ["a", 1], reason: "r" }, "intentRefs entries must be non-empty intent id strings"],
      [{ op: "demote_to_intent", ruleRef: "global:30", intentRefs: ["a", "a"], reason: "r" }, "lists the same intent id more than once"],
      [{ op: "demote_to_intent", ruleRef: "global:30", intentRefs: ["a"], copy: "true", reason: "r" }, "copy must be a boolean"],
      [{ op: "demote_to_intent", ruleRef: "global:30", intentRefs: ["a"], priority: "5", reason: "r" }, "priority must be a finite number"],
      [{ op: "demote_to_intent", ruleRef: "global:30", intentRefs: ["a"], when: "x", reason: "r" }, "when must be an array"],
      [{ op: "demote_to_intent", ruleRef: "global:30", intentRefs: ["a"], reason: "r", layer: "general" }, "has unknown keys: layer"],
    ]
    for (const [op, needle] of bad) {
      const r = parsePlanPatchCommand({ ops: [op] })
      expect(r.ok, JSON.stringify(op)).toBe(false)
      if (!r.ok) expect(r.errors.join("\n"), JSON.stringify(op)).toContain(needle)
    }
  })

  it("portfolio：层前缀定位；只触及目标层并重算 planId（确定性）；reflexRules 保留；裸 ruleRef 拒收；V1 层树门控", () => {
    const general = baseV2()
    general.planId = "ge0000000001"
    general.reflexRules = [{ priority: 99, when: [], then: { action_case: "declareEnd" }, reason: "Tier 0" }]
    const reflexBefore = structuredClone(general.reflexRules)
    const single = baseV2()
    single.planId = "si0000000001"
    const target = {
      general: general as unknown as GamePlanV1,
      singles: [{ label: "hongniu", plan: single as unknown as GamePlanV1 }],
    }
    const parsed = parsePlanPatchCommand({ ops: [demote({ ruleRef: "general:global:30", intentRefs: ["a"] })] })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const r = applyPlanPatch(target, parsed.cmd)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const r2 = applyPlanPatch(target, parsed.cmd)
    expect(r2.ok).toBe(true)
    if (!r2.ok) return
    expect(r.touchedLayers).toEqual(["general"])
    expect(r.portfolio.general.planId).not.toBe("ge0000000001")
    expect(r.portfolio.general.planId).toBe(r2.portfolio.general.planId)
    expect(r.portfolio.singles[0].plan.planId).toBe("si0000000001")
    expect(r.portfolio.general.rules).toEqual([])
    expect((r.portfolio.general as unknown as GamePlanV2).intents![0].rules!.some((x) => x.priority === 30)).toBe(true)
    expect((r.portfolio.general as unknown as GamePlanV2).reflexRules).toEqual(reflexBefore)
    expect(r.verdicts[0]).toMatchObject({
      ruleRef: "general:global:30",
      op: "demote_to_intent",
      targetRef: "general:global:30",
      producedRefs: ["intent:a:global:30"],
    })
    // 原目标不被修改
    expect(general.rules.map((x) => x.priority)).toEqual([30])
    expect(general.intents![0].rules!.map((x) => x.priority)).toEqual([1])

    const bare = applyPlanPatch(target, {
      ops: [{ op: "demote_to_intent", ruleRef: "global:30", intentRefs: ["a"], reason: "r" }],
    })
    expect(bare.ok).toBe(false)
    if (!bare.ok) expect(bare.errors.join("\n")).toContain("must carry a layer prefix")

    const v1General = baseV2()
    ;(v1General as unknown as { version: string }).version = "GamePlanV1"
    const v1Target = { general: v1General as unknown as GamePlanV1, singles: [] }
    const v1Parsed = parsePlanPatchCommand({
      ops: [{ op: "demote_to_intent", ruleRef: "general:global:30", intentRefs: ["a"], reason: "r" }],
    })
    expect(v1Parsed.ok).toBe(true)
    if (v1Parsed.ok) {
      const rv1 = applyPlanPatch(v1Target, v1Parsed.cmd)
      expect(rv1.ok).toBe(false)
      if (!rv1.ok) {
        const text = rv1.errors.join("\n")
        expect(text).toContain("intent ops require a GamePlanV2 tree")
        expect(text).toContain("@general")
      }
    }
  })

  it("配额：一次 demote（多 intent）按 1 个 op 计；maxOps 上限自然生效", () => {
    const op = demote()
    expect(parsePlanPatchCommand({ ops: [op] }, { maxOps: 1 }).ok).toBe(true)
    const two = parsePlanPatchCommand({ ops: [op, { ...op, ruleRef: "global:31" }] }, { maxOps: 1 })
    expect(two.ok).toBe(false)
    if (!two.ok) expect(two.errors.join("\n")).toContain("at most 1")
    expect(parsePlanPatchCommand({ ops: Array.from({ length: 8 }, () => op) }).ok).toBe(true)
    const nine = parsePlanPatchCommand({ ops: Array.from({ length: 9 }, () => op) })
    expect(nine.ok).toBe(false)
    if (!nine.ok) expect(nine.errors.join("\n")).toContain("at most 8")
  })
})
