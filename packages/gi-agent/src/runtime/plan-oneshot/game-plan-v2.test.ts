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
 * GamePlanV2 intent 层测试（策略网统一设计 P0，§3.4 规则 #1–#11 / §8 验收 ①②③）：
 * - V1 回归：校验结果（issue 序列逐字节）与 planId 必须与本次改动前**逐字节相同**
 *   （golden 值在本改动前用同一 fixture 采集）；
 * - V1–V11 每条各 1 正 1 负；
 * - #10：条件白名单天然排除意图运行时状态（`plan.intent.id` 必须是 unknown field）；
 * - planId 内容寻址纳入 intents（只差一条 entry_priority ⇒ 不同 planId）。
 */

import { describe, expect, it } from "vitest"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { autoRepairPlan, computePlanId, normalizePlanNumericFields, validateGamePlan } from "./validate.js"
import type { GamePlanV1 } from "./game-plan-v1.js"
import type { DecisionRuleV1 } from "./game-plan-v1.js"
import type { GamePlanV2, PlanIntentV2 } from "./game-plan-v2.js"

const CTX = { deck: { characters: [1605], cards: [322008] } }

/** V1 fixture（与改动前采集 golden 的 fixture 逐字一致） */
function baseV1(): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "p",
    parentPlanId: null,
    createdAt: "2026-09-01T00:00:00.000Z",
    author: "test",
    context: { deckCode: "code", opponent: { kind: "mirror" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 5, confidence: 0.5, keyThreats: ["x"] },
    opening: {
      chooseActive: [{ when: [], characterDefId: 1605, reason: "a" }],
      mulligan: [{ keep: { cardDefId: 322008 }, reason: "b" }],
      reroll: [{ when: [], keepElements: ["omni", "pyro"], minKeep: 2, reason: "c" }],
    },
    phases: [
      { phaseId: "setup", when: [], rules: [{ priority: 1, when: [], then: { action_case: "useSkill", skill_type: "elemental_skill" }, reason: "ph" }] },
    ],
    rules: [
      { priority: 10, when: [], then: { action_case: "playCard", card_def_id: 322008 }, reason: "g1", setsTurn: ["prep"] },
      { priority: 20, when: [{ field: "plan.turnFlag.prep", op: "==", value: true }], then: { action_case: "declareEnd" }, reason: "g2" },
    ],
    fallback: { policy: "conservative" },
  }
}

/** 合法意图（setup → burst 一条声明边；局部规则/判定齐备） */
function validIntents(): PlanIntentV2[] {
  return [
    {
      id: "setup_332006",
      kind: "setup",
      entry_when: [{ field: "self.active.energy", op: "<", value: 2 }],
      entry_priority: 100,
      rules: [{ priority: 10, when: [], then: { action_case: "useSkill", skill_type: "elemental_skill" }, reason: "ramp", sets: ["ramped"] }],
      next: [{ condition: [{ field: "plan.flag.ramped", op: "==", value: true }], to: "burst_17033", priority: 100 }],
      horizon: { min: 1, max: 3 },
    },
    {
      id: "burst_17033",
      kind: "burst",
      entry_when: [{ field: "self.active.energy", op: ">=", value: 3 }],
      entry_priority: 90,
      rules: [{ priority: 5, when: [], then: { action_case: "useSkill", skill_type: "burst" }, reason: "payoff" }],
      success_when: [{ field: "opponent.active.hp", op: "<=", value: 0 }],
    },
  ]
}

function baseV2(): GamePlanV2 {
  return { ...baseV1(), version: "GamePlanV2", intents: validIntents() }
}

const issuesAt = (plan: GamePlanV2, path: string): string[] =>
  validateGamePlan(plan, CTX).issues.filter((i) => i.path === path).map((i) => i.message)

describe("V1 回归：校验结果逐字节不变", () => {
  it("valid fixture 的 issue/warning 序列与 planId 与改动前逐字节一致", () => {
    const plan = baseV1()
    expect(JSON.stringify(validateGamePlan(plan, CTX))).toBe('{"ok":true,"issues":[],"warnings":[]}')
    expect(computePlanId(plan)).toBe("9af0688f9c23")
  })

  it("sequenceFields=false 控制臂逐字节一致（含 planId 不受影响）", () => {
    const plan = baseV1()
    expect(JSON.stringify(validateGamePlan(plan, CTX, { sequenceFields: false }))).toBe(
      '{"ok":false,"issues":[{"path":"rules[0].setsTurn","message":"unknown key: setsTurn (sequence fields are off)","repairable":false},{"path":"rules[1].when[0].field","message":"unknown field: plan.turnFlag.prep","repairable":false}],"warnings":[]}',
    )
    expect(computePlanId(plan)).toBe("9af0688f9c23")
  })

  it("无序列键的树逐字节一致", () => {
    const plan = baseV1()
    plan.rules = [baseV1().rules[0]]
    expect(JSON.stringify(validateGamePlan(plan, CTX))).toBe('{"ok":true,"issues":[],"warnings":[]}')
    expect(computePlanId(plan)).toBe("8d7883ae8b01")
  })

  it("非法字段/action_case/phaseId 的 issue 序列与顺序逐字节一致", () => {
    const plan = baseV1()
    plan.rules[0].when = [{ field: "nope.field", op: "==", value: 1 }]
    plan.rules[1].then = { action_case: "bogus" as never }
    plan.phases[0].phaseId = "bad:id"
    expect(JSON.stringify(validateGamePlan(plan, CTX))).toBe(
      '{"ok":false,"issues":[{"path":"phases[0].phaseId","message":"phaseId only allows [A-Za-z0-9_-] (a \':\' would break ruleRef parsing)","repairable":true},{"path":"rules[0].when[0].field","message":"unknown field: nope.field","repairable":false},{"path":"rules[1].then.action_case","message":"unknown action_case: bogus","repairable":false}],"warnings":[]}',
    )
    expect(computePlanId(plan)).toBe("56e6567dc8fc")
  })

  it("空计划闸（V1 消息不变）逐字节一致", () => {
    const plan = baseV1()
    plan.rules = []
    plan.phases = []
    expect(JSON.stringify(validateGamePlan(plan, CTX))).toBe(
      '{"ok":false,"issues":[{"path":"rules","message":"plan has zero rules (100% fallback is not a valid decision tree; output substantive rules)","repairable":false}],"warnings":[]}',
    )
    expect(computePlanId(plan)).toBe("ef87ca5d9513")
  })

  it("opening/fallback 的 issue 序列逐字节一致", () => {
    const plan = baseV1()
    plan.fallback = { policy: "nope" as never }
    plan.opening.mulligan = [{ reason: "no selector" }]
    plan.opening.reroll = [{ when: [], keepElements: ["bogus"], reason: "bad el" }]
    expect(JSON.stringify(validateGamePlan(plan, CTX))).toBe(
      '{"ok":false,"issues":[{"path":"opening.mulligan[0]","message":"mulligan rule needs keep or toss","repairable":false},{"path":"opening.reroll[0].keepElements[0]","message":"unknown element: bogus","repairable":false},{"path":"fallback.policy","message":"unknown fallback policy: nope","repairable":false}],"warnings":[]}',
    )
    expect(computePlanId(plan)).toBe("29e793fef825")
  })

  it("target/priority 的 issue 序列逐字节一致", () => {
    const plan = baseV1()
    plan.rules = [
      { priority: 5, when: [], then: { action_case: "switchActive", target: 9999 }, reason: "not in deck" },
      { priority: 5, when: [{ anyOf: [{ field: "self.active.hp", op: "<=", value: 3 }] }], then: { action_case: "useSkill", target: "1605" as unknown as number }, reason: "dup prio" },
    ]
    expect(JSON.stringify(validateGamePlan(plan, CTX))).toBe(
      '{"ok":false,"issues":[{"path":"rules[0].then.target","message":"character 9999 not in self deck (this rule can never match)","repairable":true},{"path":"rules[1].then.target","message":"target must be a numeric defId or opponent.active/opponent.benched, got the string \\"1605\\" (do not quote numeric ids)","repairable":true},{"path":"rules[1].priority","message":"duplicate priority 5 (first at index 0)","repairable":true}],"warnings":[]}',
    )
    expect(computePlanId(plan)).toBe("546c350a3b77")
  })

  it("引用未设置 flag 的 warning 逐字节一致（ok 仍为 true）", () => {
    const plan = baseV1()
    plan.rules = [{ priority: 1, when: [{ field: "plan.flag.never", op: "==", value: true }], then: { action_case: "declareEnd" }, reason: "orphan flag" }]
    expect(JSON.stringify(validateGamePlan(plan, CTX))).toBe(
      '{"ok":true,"issues":[],"warnings":[{"path":"rules[0].when[0].field","message":"plan.flag.never is never set by any rule\'s \\"sets\\" in this plan — the condition is always false inside this tree (game-scope flags may also be set by the other portfolio layer, so a cross-layer flag is legitimate; this check only sees one plan)","repairable":false}]}',
    )
    expect(computePlanId(plan)).toBe("1e421ac30080")
  })

  it("context/predictions 的 issue 序列逐字节一致", () => {
    const plan = baseV1()
    plan.context = { deckCode: "", opponent: { kind: "known_deck" as const } as never }
    plan.predictions = { winRateEstimate: 2, expectedRounds: 0, confidence: -1, keyThreats: null as never }
    plan.parentPlanId = 5 as never
    expect(JSON.stringify(validateGamePlan(plan, CTX))).toBe(
      '{"ok":false,"issues":[{"path":"parentPlanId","message":"must be string or null","repairable":false},{"path":"context.deckCode","message":"deckCode is required","repairable":false},{"path":"context.opponent.deckCode","message":"known_deck requires deckCode","repairable":false},{"path":"predictions.winRateEstimate","message":"must be in [0, 1]","repairable":false},{"path":"predictions.expectedRounds","message":"must be > 0","repairable":false},{"path":"predictions.confidence","message":"must be in [0, 1]","repairable":false},{"path":"predictions.keyThreats","message":"must be an array","repairable":false}],"warnings":[]}',
    )
    expect(computePlanId(plan)).toBe("0d40754fe9b3")
  })

  it("V1 计划即便携带 intents 键也不进入 V2 校验块（判别键 = version）", () => {
    const plan = baseV1() as GamePlanV1 & { intents?: unknown }
    // 非法 intent 网（重复 id / 悬空边 / 缺局部规则）——V1 版本下必须一条 intent issue 都不产生
    plan.intents = [{ id: "dup" }, { id: "dup", next: [{ condition: [], to: "nope", priority: 1 }] }]
    const r = validateGamePlan(plan, CTX)
    expect(r.ok).toBe(true)
    expect(r.issues.filter((i) => i.path.startsWith("intents"))).toEqual([])
  })

  it("未知 version 报 issue（V2 是新增合法值）", () => {
    const plan = baseV1() as unknown as { version: string }
    plan.version = "GamePlanV9"
    const r = validateGamePlan(plan as unknown as GamePlanV1, CTX)
    expect(r.issues.map((i) => i.path)).toContain("version")
    expect(r.issues.find((i) => i.path === "version")?.message).toContain('must be "GamePlanV1" or "GamePlanV2"')
  })
})

// ── M4（2026-11-23）：起草 V2 的版本硬契约（`intentsRequireV2`）────────────────
//
// 背景：判别键只有 `version`——V1 计划即使携带 `intents` 也不进入 V2 块（静默忽略整段
// 意图网）。起草 V2 时这种形态必须失败并回注重试；有因退化（V1 且不带 intents 键）仍可。
// 缺省 `undefined` ⇒ 旧的静默语义，既有调用者（reflect / candidates / 归档装载）逐字节不变。
describe("M4 intentsRequireV2：起草 V2 不得静默验收 V1+intents", () => {
  const v1WithIntents = (): GamePlanV1 & { intents?: unknown } => {
    const plan = baseV1() as GamePlanV1 & { intents?: unknown }
    plan.intents = [{ id: "dup" }, { id: "dup", next: [{ condition: [], to: "nope", priority: 1 }] }]
    return plan
  }

  it("缺省（undefined）保持旧语义：V1+intents 仍 ok（兼容 reflect / candidates / 归档装载）", () => {
    expect(validateGamePlan(v1WithIntents(), CTX).ok).toBe(true)
  })

  it("起草 V2 选项下：V1+intents ⇒ 一条 hard issue（path=intents），不进 V2 块产生细节 issue", () => {
    const r = validateGamePlan(v1WithIntents(), CTX, { intentsRequireV2: true })
    expect(r.ok).toBe(false)
    expect(r.issues.map((i) => i.path)).toEqual(["intents"])
    const message = r.issues[0].message
    expect(message).toContain('intents is a GamePlanV2-only key')
    expect(message).toContain('"version": "GamePlanV1"')
    // 可回注的修法必须写清（二选一）
    expect(message).toContain('set "version": "GamePlanV2"')
    expect(message).toContain("remove the intents key")
  })

  it("有因退化仍然允许：V1 且不带 intents 键 ⇒ 选项下照常通过", () => {
    const r = validateGamePlan(baseV1(), CTX, { intentsRequireV2: true })
    expect(r.issues).toEqual([])
    expect(r.ok).toBe(true)
  })

  it("合法 V2 计划不受该选项影响", () => {
    expect(validateGamePlan(baseV2(), CTX, { intentsRequireV2: true }).ok).toBe(true)
  })

  it("intents: [] 也按键存在处理（空数组同样是「V1 携带 intents 键」的矛盾形态）", () => {
    const plan = baseV1() as GamePlanV1 & { intents?: unknown }
    plan.intents = []
    const r = validateGamePlan(plan, CTX, { intentsRequireV2: true })
    expect(r.ok).toBe(false)
    expect(r.issues.map((i) => i.path)).toEqual(["intents"])
  })
})

describe("V2 识别与合法树", () => {
  it("合法 V2 树通过（含 intents 层）", () => {
    const r = validateGamePlan(baseV2(), CTX)
    expect(r.issues).toEqual([])
    expect(r.warnings).toEqual([])
    expect(r.ok).toBe(true)
  })

  it("intents 省略 / 为 [] 时退化为 V1 判据（空规则仍报同一条 issue）", () => {
    const noIntents = { ...baseV1(), version: "GamePlanV2" as const, rules: [], phases: [] }
    expect(validateGamePlan(noIntents, CTX).issues.map((i) => i.message))
      .toContain("plan has zero rules (100% fallback is not a valid decision tree; output substantive rules)")
    expect(validateGamePlan({ ...noIntents, intents: [] }, CTX).issues.map((i) => i.message))
      .toContain("plan has zero rules (100% fallback is not a valid decision tree; output substantive rules)")
  })
})

describe("#1 intent id charset + 唯一性", () => {
  it("正：合法 id 通过", () => {
    expect(validateGamePlan(baseV2(), CTX).issues.filter((i) => i.path.endsWith(".id"))).toEqual([])
  })

  it("负：id 缺失 / 重复 / 含 ':' 各报一条", () => {
    const plan = baseV2()
    plan.intents = [
      { id: "a", entry_priority: 10, rules: [{ priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "r" }] },
      { id: "a", entry_priority: 9, rules: [{ priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "r" }] },
      { id: "bad:id", entry_priority: 8, rules: [{ priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "r" }] },
      { entry_priority: 7, rules: [{ priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "r" }] } as unknown as PlanIntentV2,
    ]
    const msgs = validateGamePlan(plan, CTX).issues.filter((i) => i.path === "intents[1].id" || i.path === "intents[2].id" || i.path === "intents[3].id")
    expect(validateGamePlan(plan, CTX).issues.map((i) => i.path)).toEqual(expect.arrayContaining(["intents[1].id", "intents[2].id", "intents[3].id"]))
    expect(msgs.map((i) => i.message).join(" | ")).toContain("duplicate intent id: a")
    expect(msgs.find((i) => i.path === "intents[2].id")?.repairable).toBe(true)
  })
})

describe("#2 边闭合性", () => {
  it("正：to 指向已声明意图通过", () => {
    expect(validateGamePlan(baseV2(), CTX).issues.filter((i) => i.path.includes(".next["))).toEqual([])
  })

  it("负：悬空 to 报 issue（含目标 id）", () => {
    const plan = baseV2()
    plan.intents![0].next = [{ condition: [], to: "nope", priority: 1 }]
    const hit = validateGamePlan(plan, CTX).issues.find((i) => i.path === "intents[0].next[0].to")
    expect(hit?.message).toContain('edge target "nope" is not a declared intent id')
  })
})

describe("#3 同源边 priority 唯一", () => {
  it("正：同源不同 priority 通过", () => {
    const plan = baseV2()
    plan.intents![0].next = [
      { condition: [], to: "burst_17033", priority: 100 },
      { condition: [], to: "burst_17033", priority: 90 },
    ]
    expect(validateGamePlan(plan, CTX).issues.filter((i) => i.path.includes("next"))).toEqual([])
  })

  it("负：同源重复 priority 报 issue（可修复）", () => {
    const plan = baseV2()
    plan.intents![0].next = [
      { condition: [], to: "burst_17033", priority: 100 },
      { condition: [], to: "burst_17033", priority: 100 },
    ]
    const hit = validateGamePlan(plan, CTX).issues.find((i) => i.path === "intents[0].next[1].priority")
    expect(hit?.message).toContain("duplicate edge priority 100")
    expect(hit?.repairable).toBe(true)
  })
})

describe("#4 恒真 entry_when 至多一个", () => {
  it("正：一个恒真 + 一个可观测入口通过", () => {
    const plan = baseV2()
    plan.intents![0].entry_when = undefined
    expect(validateGamePlan(plan, CTX).issues.filter((i) => i.path.includes("entry_when"))).toEqual([])
  })

  it("负：两个恒真入口报在被遮蔽者上（高优先级者不报）", () => {
    const plan = baseV2()
    plan.intents![0].entry_when = undefined // entry_priority 100（获胜）
    plan.intents![1].entry_when = [] // entry_priority 90（被遮蔽）
    const hits = validateGamePlan(plan, CTX).issues.filter((i) => i.path.includes("entry_when"))
    expect(hits).toHaveLength(1)
    expect(hits[0].path).toBe("intents[1].entry_when")
    expect(hits[0].message).toContain("at most one always-true entry_when")
    expect(hits[0].message).toContain("setup_332006")
  })
})

describe("#5 entry_priority 全计划唯一", () => {
  it("正：互不相同通过", () => {
    expect(validateGamePlan(baseV2(), CTX).issues.filter((i) => i.path.endsWith("entry_priority"))).toEqual([])
  })

  it("负：重复 entry_priority 报 issue（可修复）+ 非数报类型 issue", () => {
    const plan = baseV2()
    plan.intents![1].entry_priority = 100
    const hit = validateGamePlan(plan, CTX).issues.find((i) => i.path === "intents[1].entry_priority")
    expect(hit?.message).toContain("duplicate entry_priority 100")
    expect(hit?.repairable).toBe(true)

    const plan2 = baseV2()
    ;(plan2.intents![1] as { entry_priority: unknown }).entry_priority = "high"
    expect(issuesAt(plan2, "intents[1].entry_priority")[0]).toContain("must be a finite number")
  })
})

describe("#6 horizon 界限", () => {
  it("正：min 0 / max 1 / max==min 都通过", () => {
    const plan = baseV2()
    plan.intents![0].horizon = { min: 0, max: 1 }
    plan.intents![1].horizon = { min: 2, max: 2 }
    expect(validateGamePlan(plan, CTX).issues.filter((i) => i.path.includes("horizon"))).toEqual([])
  })

  it("负：min<0 / max<1 / max<min 各报一条", () => {
    const plan = baseV2()
    plan.intents![0].horizon = { min: -1 }
    plan.intents![1].horizon = { max: 0 }
    const r = validateGamePlan(plan, CTX)
    expect(r.issues.find((i) => i.path === "intents[0].horizon.min")?.message).toContain("must be >= 0")
    expect(r.issues.find((i) => i.path === "intents[1].horizon.max")?.message).toContain("must be >= 1")

    const plan2 = baseV2()
    plan2.intents![0].horizon = { min: 3, max: 1 }
    const hit = validateGamePlan(plan2, CTX).issues.find((i) => i.path === "intents[0].horizon")
    expect(hit?.message).toContain("must be >= horizon.min")
  })
})

describe("#7（warning）判定/horizon 必须与边或局部规则并存", () => {
  it("正：有局部规则的意图带 horizon 不产生 warning", () => {
    expect(validateGamePlan(baseV2(), CTX).warnings).toEqual([])
  })

  it("负：纯壳意图报 warning（不阻断 ok）", () => {
    const plan = baseV2()
    plan.intents = [
      ...validIntents(),
      { id: "shell", entry_priority: 50, rules: [], horizon: { max: 2 } },
    ]
    const r = validateGamePlan(plan, CTX)
    expect(r.ok).toBe(true)
    const hit = r.warnings.find((w) => w.path === "intents[2]")
    expect(hit?.message).toContain("declares horizon/verdicts but has no local rules and no next edge")
  })
})

describe("#8 kind ∈ IntentKindV2", () => {
  it("正：六个合法 kind 值全部通过", () => {
    for (const kind of ["setup", "pivot", "convert", "burst", "survive", "exit"] as const) {
      const plan = baseV2()
      plan.intents![0].kind = kind
      expect(validateGamePlan(plan, CTX).issues.filter((i) => i.path.endsWith(".kind"))).toEqual([])
    }
  })

  it("负：未知 kind 报 issue", () => {
    const plan = baseV2()
    ;(plan.intents![0] as { kind: unknown }).kind = "rush"
    expect(issuesAt(plan, "intents[0].kind")[0]).toContain("unknown intent kind: rush")
  })
})

describe("#9 局部规则走同一 validateRule 通道", () => {
  it("正：合法局部规则（含 sets/skill_type/card_def_id）通过", () => {
    expect(validateGamePlan(baseV2(), CTX).issues).toEqual([])
  })

  it("负：局部规则的 then 校验与全局规则同一实现（同措辞、同路径前缀）", () => {
    const plan = baseV2()
    plan.intents![0].rules = [
      { priority: 10, when: [], then: { action_case: "playCard", card_def_id: 999999 }, reason: "not in deck" },
      { priority: 12, when: [], then: { action_case: "playCard", card_def_id: 322008, skill_def_id: 17033 }, reason: "skill_def_id outside useSkill" },
      { priority: 10, when: [], then: { action_case: "declareEnd" }, reason: "dup priority" },
    ]
    const r = validateGamePlan(plan, CTX)
    expect(r.issues.map((i) => i.path)).toEqual(expect.arrayContaining([
      "intents[0].rules[0].then.card_def_id",
      "intents[0].rules[1].then.skill_def_id",
      "intents[0].rules[2].priority",
    ]))
    expect(r.issues.find((i) => i.path === "intents[0].rules[0].then.card_def_id")?.message).toBe("card 999999 not in deck")
  })

  it("负：缺少 reason 的局部规则被同一通道拦下", () => {
    const plan = baseV2()
    plan.intents![0].rules = [{ priority: 10, when: [], then: { action_case: "declareEnd" }, reason: "" }]
    expect(issuesAt(plan, "intents[0].rules[0].reason")[0]).toContain("reason is required")
  })
})

describe("#10 条件白名单天然排除意图运行时状态", () => {
  it("正：白名单字段（含 flag / 能量 / 骰子）在入口与边条件里通过", () => {
    const plan = baseV2()
    plan.intents![0].entry_when = [
      { field: "self.active.energy", op: "<", value: 2 },
      { field: "dice.pyro+omni", op: ">=", value: 3 },
    ]
    plan.intents![0].next = [{ condition: [{ field: "plan.turnFlag.ramped", op: "==", value: true }], to: "burst_17033", priority: 1 }]
    expect(validateGamePlan(plan, CTX).issues.filter((i) => i.message.startsWith("unknown field"))).toEqual([])
  })

  it("负：plan.intent.id / intent.actions 之类运行时指针必须是 unknown field", () => {
    const plan = baseV2()
    plan.intents![0].entry_when = [{ field: "plan.intent.id", op: "==", value: "setup_332006" }]
    plan.intents![0].next = [{ condition: [{ field: "plan.intent.actions", op: ">=", value: 2 }], to: "burst_17033", priority: 1 }]
    const r = validateGamePlan(plan, CTX)
    expect(r.issues.find((i) => i.path === "intents[0].entry_when[0].field")?.message).toBe("unknown field: plan.intent.id")
    expect(r.issues.find((i) => i.path === "intents[0].next[0].condition[0].field")?.message).toBe("unknown field: plan.intent.actions")
  })

  it("负：入口/判定条件的结构错误走同一通道（entry_when 非数组 / 边 condition 非数组）", () => {
    const plan = baseV2()
    ;(plan.intents![0] as { entry_when: unknown }).entry_when = { field: "self.active.hp", op: "<=", value: 3 }
    ;(plan.intents![0].next![0] as { condition: unknown }).condition = { field: "self.active.hp", op: "<=", value: 3 }
    const r = validateGamePlan(plan, CTX)
    expect(r.issues.find((i) => i.path === "intents[0].entry_when")?.message).toBe("entry_when must be an array")
    expect(r.issues.find((i) => i.path === "intents[0].next[0].condition")?.message).toBe("condition must be an array")
  })
})

describe("#11 空计划闸扩展", () => {
  it("正：全局/阶段 0 条规则但意图局部有规则 ⇒ 通过", () => {
    const plan = baseV2()
    plan.rules = []
    plan.phases = []
    const r = validateGamePlan(plan, CTX)
    expect(r.issues.filter((i) => i.path === "rules")).toEqual([])
    expect(r.ok).toBe(true)
  })

  it("负：全局 + 阶段 + 意图局部合计 0 条规则 ⇒ 报扩展闸 issue", () => {
    const plan = baseV2()
    plan.rules = []
    plan.phases = []
    plan.intents = plan.intents!.map((i) => ({ ...i, rules: [] }))
    const hit = validateGamePlan(plan, CTX).issues.find((i) => i.path === "rules")
    expect(hit?.message).toContain("plan has zero rules across global + phases + intents")
  })
})

describe("#12（P3 增量，D-b）evidence.source 闭词表 / confidence ∈ [0,1]", () => {
  it("正：author / skeleton / self_play_cluster / combat_window 四值全部放行（后两值为 schema 预留）", () => {
    for (const source of ["author", "skeleton", "self_play_cluster", "combat_window"] as const) {
      const plan = baseV2()
      plan.intents![0].evidence = { source, confidence: 0.5 }
      const r = validateGamePlan(plan, CTX)
      expect(r.issues.filter((i) => i.path.startsWith("intents[0].evidence")), source).toEqual([])
      expect(r.ok, source).toBe(true)
    }
    // confidence 省略也合法；边界 0 / 1 合法
    const noConf = baseV2()
    noConf.intents![0].evidence = { source: "skeleton" }
    expect(validateGamePlan(noConf, CTX).issues.filter((i) => i.path.includes("evidence"))).toEqual([])
    for (const confidence of [0, 1]) {
      const p = baseV2()
      p.intents![0].evidence = { source: "author", confidence }
      expect(validateGamePlan(p, CTX).issues.filter((i) => i.path.includes("evidence")), String(confidence)).toEqual([])
    }
  })

  it("负：未知 source ⇒ hard issue（列出合法值 + 预留语义）", () => {
    const plan = baseV2()
    plan.intents![1].evidence = { source: "llm_guess" as never }
    const hit = issuesAt(plan, "intents[1].evidence.source")
    expect(hit).toHaveLength(1)
    expect(hit[0]).toContain("unknown evidence.source: llm_guess")
    expect(hit[0]).toContain("the latter two are reserved provenance values")
    expect(validateGamePlan(plan, CTX).ok).toBe(false)
  })

  it("负：confidence 越界/NaN/非数 ⇒ hard issue；evidence 非对象 ⇒ hard issue", () => {
    for (const confidence of [-0.1, 1.5, Number.NaN] as const) {
      const plan = baseV2()
      plan.intents![0].evidence = { source: "author", confidence }
      const hit = issuesAt(plan, "intents[0].evidence.confidence")
      expect(hit, String(confidence)).toHaveLength(1)
      expect(hit[0]).toContain("finite number in [0,1]")
    }
    const bad = baseV2()
    bad.intents![0].evidence = "author" as never
    expect(issuesAt(bad, "intents[0].evidence")).toHaveLength(1)
    // V1 计划不受影响（不进入 V2 块）
    expect(validateGamePlan(baseV1(), CTX).ok).toBe(true)
  })
})

describe("planId 内容寻址纳入 intents", () => {
  it("V2：只差一条 entry_priority ⇒ planId 不同；内容相同 ⇒ planId 相同", () => {
    const a = baseV2()
    const b = baseV2()
    b.intents![1].entry_priority = 91
    expect(computePlanId(a)).not.toBe(computePlanId(b))
    expect(computePlanId(a)).toBe(computePlanId(baseV2()))
  })

  it("V2：只有 intents 不同（其余逐字相同）⇒ planId 不同", () => {
    const withIntents = baseV2()
    const withoutIntents: GamePlanV2 = { ...baseV2(), intents: [] }
    expect(computePlanId(withIntents)).not.toBe(computePlanId(withoutIntents))
  })

  it("V2：planId/parentPlanId/derivedFromPlanId/createdAt 仍被剔除（同内容不同元数据 ⇒ 同 planId）", () => {
    const a = baseV2()
    const b = baseV2()
    b.planId = "other"
    b.parentPlanId = "parent"
    b.derivedFromPlanId = "intermediate"
    b.createdAt = "2030-01-01T00:00:00.000Z"
    expect(computePlanId(a)).toBe(computePlanId(b))
    // 显式 null 同理（兼容手工/旧产物形态）
    const c = baseV2()
    c.derivedFromPlanId = null
    expect(computePlanId(c)).toBe(computePlanId(a))
  })

  it("V1：derivedFromPlanId 是增量可选键——合法字符串放行，非字符串报一条 issue", () => {
    const ok = baseV1()
    ok.derivedFromPlanId = "abc123456789"
    expect(validateGamePlan(ok, CTX).issues.filter((i) => i.path === "derivedFromPlanId")).toEqual([])
    // 旧产物无该键 ⇒ 零 issue、零警告（逐字节兼容）
    expect(validateGamePlan(baseV1(), CTX).issues.filter((i) => i.path === "derivedFromPlanId")).toEqual([])

    const bad = baseV1()
    bad.derivedFromPlanId = 5 as never
    const issue = validateGamePlan(bad, CTX).issues.find((i) => i.path === "derivedFromPlanId")
    expect(issue?.message).toBe("must be string or null")
    expect(issue?.repairable).toBe(false)
  })

  it("intents[] 顺序无语义但参与内容寻址（顺序不同 ⇒ 不同 planId，改序须显式重算）", () => {
    const a = baseV2()
    const b = baseV2()
    b.intents = [b.intents![1], b.intents![0]]
    expect(computePlanId(a)).not.toBe(computePlanId(b))
  })
})

// ── P1 遗留项 ②：normalize/autoRepair 保型放宽到 V2（V1 行为逐字节不变）──────

describe("normalizePlanNumericFields / autoRepairPlan × GamePlanV2", () => {
  it("保型：V2 入 V2 出（version/intents 不被削平）", () => {
    const out = normalizePlanNumericFields(baseV2())
    expect(out.version).toBe("GamePlanV2")
    expect(out.intents).toEqual(baseV2().intents)
  })

  it("意图网数值字段同通道规范化（entry_priority/priority/horizon/边 priority 的字符串形态）", () => {
    const plan = baseV2()
    plan.intents![0].entry_priority = "100" as unknown as number
    plan.intents![0].horizon = { min: "1", max: "3" } as unknown as { min: number; max: number }
    plan.intents![0].rules[0].priority = "10" as unknown as number
    plan.intents![0].next![0].priority = "100" as unknown as number
    const out = normalizePlanNumericFields(plan)
    expect(out.intents![0].entry_priority).toBe(100)
    expect(out.intents![0].horizon).toEqual({ min: 1, max: 3 })
    expect(out.intents![0].rules[0].priority).toBe(10)
    expect(out.intents![0].next![0].priority).toBe(100)
  })

  it("LLM 把 intents / 意图 rules / next 写成单对象时数组化", () => {
    const plan = baseV2()
    // 单对象形态（LLM 常见错误）
    const single = { ...plan, intents: { ...plan.intents![0], rules: plan.intents![0].rules[0] } } as unknown as GamePlanV2
    const out = normalizePlanNumericFields(single)
    expect(Array.isArray(out.intents)).toBe(true)
    expect(Array.isArray(out.intents![0].rules)).toBe(true)
  })

  it("V1 形态不变：不新增 intents 键（planId 不受影响）", () => {
    const v1 = baseV1()
    const out = normalizePlanNumericFields(v1)
    expect(out.version).toBe("GamePlanV1")
    expect(out).not.toHaveProperty("intents")
    expect(computePlanId(out)).toBe(computePlanId(v1))
  })

  it("autoRepairPlan：意图局部死规则（牌表外 card_def_id）按同一判据移除并记 dropped", () => {
    const plan = baseV2()
    plan.intents![0].rules = [
      ...plan.intents![0].rules,
      { priority: 99, when: [], then: { action_case: "playCard", card_def_id: 999999 }, reason: "死规则" },
    ]
    const { plan: repaired, dropped } = autoRepairPlan(plan, CTX)
    expect(repaired.version).toBe("GamePlanV2")
    expect(repaired.intents![0].rules.some((r) => r.then?.card_def_id === 999999)).toBe(false)
    expect(dropped.some((d) => d.includes("intent(setup_332006)"))).toBe(true)
    // 合法规则原样保留
    expect(repaired.intents![0].rules.map((r) => r.priority)).toEqual([10])
  })
})

// ── -07（2026-11-23）：提示示例与校验同一口径（H2/H3 回归）────────────────────
// 依据：-06 审计 H2（rules 必填但写作纪律写成"规则或出边二选一"）与 H3（intent-script.md
// 的 Example 1 悬空边，照抄即硬错）。判据不靠文本模糊匹配：把示例的 intents 原样放进
// 一棵合法 V2 树跑**完整** validateGamePlan——示例必须真的过闸，作者首轮才能直接用。
describe("-07 提示示例与校验同一口径（intent-script.md Example 1）", () => {
  it("照抄示例的 intents 能过完整校验（rules 必填可空 + 边闭合）", () => {
    const body = readFileSync(fileURLToPath(new URL("./prompts/intent-script.md", import.meta.url)), "utf-8")
    const at = body.indexOf("**Example 1")
    expect(at).toBeGreaterThan(0)
    const open = body.indexOf("```jsonc", at)
    const close = body.indexOf("```", open + "```jsonc".length)
    expect(open).toBeGreaterThan(at)
    expect(close).toBeGreaterThan(open)
    const example = JSON.parse(body.slice(open + "```jsonc".length, close)) as { version: string; intents: PlanIntentV2[] }
    expect(example.version).toBe("GamePlanV2")
    // 示例引用的角色 defId（2203）必须在牌表内；其余 fixture 沿用 baseV2
    const plan: GamePlanV2 = { ...baseV2(), intents: example.intents }
    const r = validateGamePlan(plan, { deck: { characters: [1605, 2203], cards: [322008] } })
    expect(r.issues).toEqual([])
    expect(r.ok).toBe(true)
  })
})

describe("strictV2IntentGuards (Strategy 1)", () => {
  const strictOpts = { intentsRequireV2: true, strictV2IntentGuards: true } as const

  it("default (strictV2IntentGuards omitted/false) keeps legacy V2 compatibility", () => {
    const plan = baseV2()
    plan.context = { deckCode: "code", opponent: { kind: "unknown_deck" } }
    plan.intents = [
      {
        id: "convert_unguarded",
        kind: "convert",
        entry_when: [{ field: "opponent.active.aura", op: "==", value: "cryo" }],
        entry_priority: 80,
        rules: [
          { priority: 10, when: [{ field: "opp.threat.lethal", op: "==", value: false }], then: { action_case: "switchActive", target: 1605 }, reason: "sw" },
          { priority: 5, when: [], then: { action_case: "useSkill", skill_type: "normal_attack" }, reason: "na" },
        ],
      },
    ]
    const legacy = validateGamePlan(plan, CTX)
    expect(legacy.ok).toBe(true)
    const explicitOff = validateGamePlan(plan, CTX, { strictV2IntentGuards: false })
    expect(explicitOff.ok).toBe(true)
  })

  it("G1: blocks offensive switchActive without dice gate (even with opp.threat.lethal == false) and allows dice-gated + defensive switches", () => {
    const blocked = baseV2()
    blocked.intents = [
      {
        id: "convert_line",
        kind: "convert",
        entry_when: [{ field: "opponent.active.aura", op: "==", value: "pyro" }],
        entry_priority: 80,
        rules: [
          {
            priority: 10,
            when: [{ field: "opp.threat.lethal", op: "==", value: false }],
            then: { action_case: "switchActive", target: 1605 },
            reason: "unguarded offensive switch",
          },
        ],
      },
    ]
    const resBlocked = validateGamePlan(blocked, CTX, strictOpts)
    expect(resBlocked.ok).toBe(false)
    expect(resBlocked.issues).toEqual([
      expect.objectContaining({ path: "intents[0].rules[0].then", repairable: true }),
    ])
    expect(resBlocked.issues[0]!.message).toContain("strictV2IntentGuards(G1)")

    const allowed = baseV2()
    allowed.intents = [
      {
        id: "convert_gated",
        kind: "convert",
        entry_when: [{ field: "opponent.active.aura", op: "==", value: "pyro" }],
        entry_priority: 90,
        rules: [
          {
            priority: 10,
            when: [{ field: "dice.total", op: ">=", value: 4 }],
            then: { action_case: "switchActive", target: 1605 },
            reason: "dice-gated switch",
          },
        ],
      },
      {
        id: "survive_kind",
        kind: "survive",
        entry_when: [{ field: "round", op: ">=", value: 1 }],
        entry_priority: 80,
        rules: [
          { priority: 10, when: [], then: { action_case: "switchActive", target: 1605 }, reason: "survive kind" },
        ],
      },
      {
        id: "pivot_hp_threat",
        kind: "pivot",
        entry_when: [{ field: "round", op: ">=", value: 2 }],
        entry_priority: 70,
        rules: [
          { priority: 20, when: [{ field: "self.active.hp", op: "<=", value: 3 }], then: { action_case: "switchActive", target: 1605 }, reason: "low hp" },
          { priority: 10, when: [{ field: "opp.threat.lethal", op: "==", value: true }], then: { action_case: "switchActive", target: 1605 }, reason: "lethal threat" },
        ],
      },
    ]
    const resAllowed = validateGamePlan(allowed, CTX, strictOpts)
    expect(resAllowed.issues).toEqual([])
    expect(resAllowed.ok).toBe(true)
  })

  it("G1: dice.total >= 1 is zero-selectivity for a payable switch (P4a's judgement) and does not satisfy the gate", () => {
    // 回归：旧实现把 `dice.total >= 1` 当成有效闸 ⇒ G1 通过，而 fields-lint 的 P4a 又判
    // 「zero selectivity — safe to delete the condition」⇒ 两条阻断规则互相拆台，作者在
    // 「加闸 / 删闸」之间来回改也永远无法同时满足。
    const makePlan = (when: DecisionRuleV1["when"]) => {
      const p = baseV2()
      p.intents = [
        {
          id: "convert_trivial",
          kind: "convert",
          entry_when: [{ field: "opponent.active.aura", op: "==", value: "pyro" }],
          entry_priority: 80,
          rules: [{ priority: 10, when, then: { action_case: "switchActive", target: 1605 }, reason: "switch" }],
        },
      ]
      return p
    }
    const trivialGates: DecisionRuleV1["when"][] = [
      [{ field: "dice.total", op: ">=", value: 1 }],
      [{ field: "dice.total", op: ">", value: 0 }],
    ]
    for (const when of trivialGates) {
      const res = validateGamePlan(makePlan(when), CTX, strictOpts)
      expect(res.ok).toBe(false)
      expect(res.issues).toEqual([expect.objectContaining({ path: "intents[0].rules[0].then", repairable: true })])
      expect(res.issues[0]!.message).toContain("strictV2IntentGuards(G1)")
      // 文案点名「dice.total >= 1 不算」并给出可执行替代，模型才知道往哪改
      expect(res.issues[0]!.message).toContain("dice.total >= 1")
      expect(res.issues[0]!.message).toContain("selectivity")
    }
    // 反例：有预留语义的阈值仍是有效闸（换人 1 骰 + 后续动作预算）
    const reservation = validateGamePlan(makePlan([{ field: "dice.total", op: ">=", value: 2 }]), CTX, strictOpts)
    expect(reservation.issues).toEqual([])
    expect(reservation.ok).toBe(true)
    // 反例：元素闸对换人不是恒真（换人可用任意骰）
    const elementGate = validateGamePlan(makePlan([{ field: "dice.electro", op: ">=", value: 1 }]), CTX, strictOpts)
    expect(elementGate.issues).toEqual([])
    expect(elementGate.ok).toBe(true)
  })

  it("G2: blocks generic normal_attack catch-all without synergy and allows summon/aura/prefer_reaction/kills/damage_min", () => {
    const blocked = baseV2()
    blocked.intents = [
      {
        id: "broad_na",
        kind: "setup",
        entry_when: [{ field: "round", op: ">=", value: 1 }],
        entry_priority: 80,
        rules: [
          {
            priority: 10,
            when: [{ field: "dice.total", op: ">=", value: 3 }],
            then: { action_case: "useSkill", skill_type: "normal_attack" },
            reason: "generic na catch-all",
          },
        ],
      },
    ]
    const resBlocked = validateGamePlan(blocked, CTX, strictOpts)
    expect(resBlocked.ok).toBe(false)
    expect(resBlocked.issues).toEqual([
      expect.objectContaining({ path: "intents[0].rules[0].then", repairable: true }),
    ])
    expect(resBlocked.issues[0]!.message).toContain("strictV2IntentGuards(G2)")

    const allowed = baseV2()
    allowed.intents = [
      {
        id: "summon_synergy_na",
        kind: "convert",
        entry_when: [{ field: "self.summons.count", op: ">=", value: 1 }],
        entry_priority: 90,
        rules: [{ priority: 10, when: [], then: { action_case: "useSkill", skill_type: "normal_attack" }, reason: "na w/ summon" }],
      },
      {
        id: "aura_synergy_na",
        kind: "convert",
        entry_when: [{ field: "opponent.active.aura", op: "==", value: "hydro" }],
        entry_priority: 80,
        rules: [{ priority: 10, when: [], then: { action_case: "useSkill", skill_type: "normal_attack" }, reason: "na w/ aura" }],
      },
      {
        id: "targeted_na",
        kind: "burst",
        entry_when: [{ field: "round", op: ">=", value: 2 }],
        entry_priority: 70,
        rules: [
          { priority: 30, when: [], then: { action_case: "useSkill", skill_type: "normal_attack", prefer_reaction: ["Melt"] }, reason: "rxn" },
          { priority: 20, when: [], then: { action_case: "useSkill", skill_type: "normal_attack", kills: true }, reason: "kill" },
          { priority: 10, when: [], then: { action_case: "useSkill", skill_type: "normal_attack", damage_min: 3 }, reason: "dmg" },
        ],
      },
    ]
    const resAllowed = validateGamePlan(allowed, CTX, strictOpts)
    expect(resAllowed.issues).toEqual([])
    expect(resAllowed.ok).toBe(true)
  })

  it("G3: blocks unknown_deck conservative plan missing unconditional declareEnd in global rules[], allows known_deck or when present", () => {
    const blocked = baseV2()
    blocked.context = { deckCode: "code", opponent: { kind: "unknown_deck" } }
    const resBlocked = validateGamePlan(blocked, CTX, strictOpts)
    expect(resBlocked.ok).toBe(false)
    expect(resBlocked.issues).toEqual([
      expect.objectContaining({ path: "rules", repairable: true }),
    ])
    expect(resBlocked.issues[0]!.message).toContain("strictV2IntentGuards(G3)")

    const withEnd = baseV2()
    withEnd.context = { deckCode: "code", opponent: { kind: "unknown_deck" } }
    withEnd.rules = [
      ...withEnd.rules,
      { priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "terminal end" },
    ]
    expect(validateGamePlan(withEnd, CTX, strictOpts).ok).toBe(true)

    const knownDeck = baseV2()
    knownDeck.context = { deckCode: "code", opponent: { kind: "known_deck", deckCode: "opp" } }
    expect(validateGamePlan(knownDeck, CTX, strictOpts).ok).toBe(true)
  })

  it("G4: emits non-blocking warning when script has burst step without local or global burst rule backup", () => {
    const plan = baseV2()
    plan.intents = [
      {
        id: "script_burst",
        kind: "burst",
        entry_when: [{ field: "self.active.energy", op: ">=", value: 2 }],
        entry_priority: 80,
        rules: [],
        script: {
          after_exhausted: "restart",
          steps: [
            {
              id: "fire_burst",
              checkpoint: [{ field: "self.active.energy", op: ">=", value: 2 }],
              then: { action_case: "useSkill", skill_type: "burst" },
              reason: "burst step",
            },
          ],
        },
        horizon: { max: 2 },
      },
    ]
    const res = validateGamePlan(plan, CTX, { ...strictOpts, optionSequences: true })
    expect(res.ok).toBe(true)
    expect(res.issues).toEqual([])
    expect(res.warnings).toContainEqual(
      expect.objectContaining({
        path: "intents[0].script",
        repairable: false,
        message: expect.stringContaining("strictV2IntentGuards(G4)"),
      }),
    )
  })
})
