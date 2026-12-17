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
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * `evolution/v4-behavior-id` 窄测（**全离线**：纯函数、零 IO、零模型）。
 *
 * 钉住四条承诺：
 * 1. **V3 字节不变**：无 V4 字段的树经 `behaviorIdOf(layers, null)` 必须与
 *    `v3BehaviorId(layers)` 完全相同（用 pin 字面量钉住，防止有人顺手改 v3 语义）；
 * 2. **出现 V4 字段即新身份**：字段存在性触发（不只显式配置），覆盖顶层键、意图键、
 *    reroll 键与 `when` 里引用的四组战术谓词；
 * 3. **散文不参与**：改 `reason` / `label` 文本不换身份，也不触发版本切换（不扫文本）；
 * 4. **配置全量入哈希**：求解器开关/版本/预算、能力声明、未知字段路径都会改变身份；
 *    关闭态惰性预算不改变身份。
 */

import { describe, expect, it } from "vitest"
import { v3BehaviorId } from "./v3-cycle.js"
import {
  behaviorIdOf,
  behaviorIdVersionOf,
  behaviorIdVersionOfLayers,
  deriveV4RunConfigFromLayers,
  parseV4RunConfig,
  planFeaturesPresentIn,
  resolveV4RunConfig,
  runConfigFingerprintOf,
  turnSolverEnabledOf,
  turnSolverFingerprintOfRun,
  v3BaselineBehaviorIdOf,
  v4BehaviorPayloadOf,
  v4FieldPathsPresentIn,
  V3_RUN_CONFIG_FINGERPRINT,
  V4_RUN_CONFIG_SCHEMA,
  type V4RunConfigV1,
} from "./v4-behavior-id.js"
import { resolveTurnSolverOptions, TURN_SOLVER_DISABLED, TURN_SOLVER_VERSION } from "./turn-solver-config.js"

/** 当前实现（未被本 Stage 修改）的 V3 语义哈希：改 v3BehaviorId 会先红在这里 */
const PIN_GENERAL = "a46d28c5b19834562974f01225c0377de75fa0a09624288715f897a253d9eaba"
const PIN_TWO_LAYERS = "c17d1f764ca1a735920f51ff0aa08f4ab5075fb5a0e30139f1b30ec209f8b82c"

const BASE_PLAN = {
  version: "GamePlanV2",
  planId: "p1",
  createdAt: "2026-12-01T00:00:00.000Z",
  author: "m",
  predictions: { winRateEstimate: 0.5, expectedRounds: 4, confidence: 0.5, keyThreats: [] },
  opening: {
    chooseActive: [{ when: [], choose: { by: "defId", defId: 1307 } }],
    mulligan: [],
    reroll: [{ when: [], keepElements: ["electro"], minKeep: 1 }],
  },
  phases: [{ when: [], allow: ["action", "declareEnd"] }],
  rules: [{ when: [], then: { kind: "action", action: { type: "skill", skillDefId: 13071 } }, reason: "r0" }],
  intents: [{ id: "open", kind: "opening", label: "开局", entry_priority: 0, entry_when: [], rules: [] }],
  fallback: { policy: "declareEnd" },
  values: { "defId:1307": { value: 3 } },
  budget: { perTurn: [{ diceMax: 3, when: [] }] },
  /** 旧树本来就可能带的段落：属于 V3 legacy（不触发 V4，但 V4 身份会纳入哈希） */
  roles: { opening: 1307 },
  chance: { nodes: [] },
}

it("self.nextActive 的右值动态引用同样不能进入 V3 对照臂", () => {
  const layers = general({ ...BASE_PLAN, rules: [{ when: [{ field: "self.active.hp", op: "gt", value: "$self.nextActive.hp" }] }] })
  expect(v4FieldPathsPresentIn(layers)).toContain("when:self.nextActive.hp")
  expect(() => v3BaselineBehaviorIdOf(layers)).toThrow()
})

type Layers = readonly { readonly route: string; readonly plan: object }[]

function general(plan: object = BASE_PLAN): Layers {
  return [{ route: "general", plan }]
}

const TWO_LAYERS: Layers = [
  { route: "general", plan: BASE_PLAN },
  { route: "single:train", plan: { ...BASE_PLAN, values: {} } },
]

function v4Config(raw: Record<string, unknown>): V4RunConfigV1 {
  const parsed = parseV4RunConfig({ schema: V4_RUN_CONFIG_SCHEMA, planFeatures: [], ...raw })
  if (parsed.config === null) throw new Error(parsed.errors.join("; "))
  return parsed.config
}

describe("V3 基线的字节不变承诺", () => {
  it("behaviorIdOf(layers, null/undefined) === v3BehaviorId（同一个函数调用）", () => {
    expect(behaviorIdOf(general(), null)).toBe(v3BehaviorId(general()))
    expect(behaviorIdOf(general())).toBe(v3BehaviorId(general()))
    expect(v3BaselineBehaviorIdOf(general())).toBe(v3BehaviorId(general()))
  })

  it("钉住当前 V3 语义哈希（顺手改 v3BehaviorId 会先红）", () => {
    expect(v3BehaviorId(general())).toBe(PIN_GENERAL)
    expect(v3BehaviorId(TWO_LAYERS)).toBe(PIN_TWO_LAYERS)
    expect(behaviorIdOf(TWO_LAYERS, null)).toBe(PIN_TWO_LAYERS)
  })

  it("旧树的 roles / chance 不算 V4 字段：仍走 V3", () => {
    expect(v4FieldPathsPresentIn(general())).toEqual([])
    expect(planFeaturesPresentIn(general())).toEqual([])
    expect(behaviorIdVersionOfLayers(general(), null)).toBe(3)
    expect(behaviorIdVersionOf(null)).toBe(3)
    expect(runConfigFingerprintOf(null)).toBe(V3_RUN_CONFIG_FINGERPRINT)
  })

  it("只有 reason / label 文本不同 ⇒ 身份不变（V3 与 V4 都成立）", () => {
    const annotated = {
      ...BASE_PLAN,
      rules: [{ ...BASE_PLAN.rules[0], reason: "完全重写的解释" }],
      intents: [{ ...BASE_PLAN.intents[0], label: "新标签", kind: "close", evidence: { source: "author" } }],
    }
    expect(v3BehaviorId(general(annotated))).toBe(v3BehaviorId(general()))
    expect(behaviorIdOf(general(annotated), null)).toBe(v3BehaviorId(general()))
  })
})

describe("出现 V4 字段即切版本（没有显式配置时也必须识别）", () => {
  const cases: { name: string; plan: object }[] = [
    { name: "顶层 onDefeatChooseActive", plan: { ...BASE_PLAN, onDefeatChooseActive: [{ when: [], choose: { by: "defId", defId: 1307 } }] } },
    { name: "顶层 handPolicy", plan: { ...BASE_PLAN, handPolicy: { protect: [321006] } } },
    {
      name: "意图级 handPolicy",
      plan: { ...BASE_PLAN, intents: [{ ...BASE_PLAN.intents[0], handPolicy: { preferDiscard: [321006] } }] },
    },
    {
      name: "意图级 phaseClass（纯标注也算 V4 字段）",
      plan: { ...BASE_PLAN, intents: [{ ...BASE_PLAN.intents[0], phaseClass: "opening" }] },
    },
    {
      name: "意图级 allowEarlyEndForInitiative",
      plan: { ...BASE_PLAN, intents: [{ ...BASE_PLAN.intents[0], allowEarlyEndForInitiative: true }] },
    },
    {
      name: "reroll buckets",
      plan: {
        ...BASE_PLAN,
        opening: { ...BASE_PLAN.opening, reroll: [{ ...BASE_PLAN.opening.reroll[0], buckets: [{ kind: "element", element: "hydro", count: 3, priority: 1 }] }] },
      },
    },
    {
      name: "reroll keepOmni（提案样例里的同族开关）",
      plan: {
        ...BASE_PLAN,
        opening: { ...BASE_PLAN.opening, reroll: [{ ...BASE_PLAN.opening.reroll[0], keepOmni: true }] },
      },
    },
    {
      name: "reroll intentIds",
      plan: { ...BASE_PLAN, opening: { ...BASE_PLAN.opening, reroll: [{ ...BASE_PLAN.opening.reroll[0], intentIds: ["open"] }] } },
    },
  ]
  for (const { name, plan } of cases) {
    it(`${name} ⇒ 版本 4，且身份与 V3 基线不同`, () => {
      expect(v4FieldPathsPresentIn(general(plan)).length).toBeGreaterThan(0)
      expect(behaviorIdVersionOfLayers(general(plan), null)).toBe(4)
      const id = behaviorIdOf(general(plan), null)
      expect(id).not.toBe(v3BehaviorId(general()))
      expect(id).toMatch(/^[0-9a-f]{64}$/)
      // 同一个 V3 身份不能再被算出来（否则会出现同树两个身份并存）
      expect(() => v3BaselineBehaviorIdOf(general(plan))).toThrow(/V4 字段/)
    })
  }

  it("reroll 扩展键（buckets / intentIds / keepOmni）统一归入 rerollBuckets", () => {
    const variants = [
      { buckets: [{ kind: "element", element: "hydro", count: 3, priority: 1 }] },
      { intentIds: ["open"] },
      { keepOmni: true },
    ]
    for (const extra of variants) {
      const plan = { ...BASE_PLAN, opening: { ...BASE_PLAN.opening, reroll: [{ ...BASE_PLAN.opening.reroll[0], ...extra }] } }
      expect(planFeaturesPresentIn(general(plan))).toEqual(["rerollBuckets"])
      expect(behaviorIdVersionOfLayers(general(plan), null)).toBe(4)
    }
  })

  it("仅在 when 里引用战术谓词（没有任何新键）也切版本，并归入 tacticalPredicates", () => {
    const predicateOnly = {
      ...BASE_PLAN,
      rules: [{
        when: [{ field: "opponent.nextActive.hp", op: "<=", value: 3 }],
        then: { kind: "action", action: { type: "skill", skillDefId: 13071 } },
        reason: "算血",
      }],
    }
    expect(planFeaturesPresentIn(general(predicateOnly))).toEqual(["tacticalPredicates"])
    expect(behaviorIdVersionOfLayers(general(predicateOnly), null)).toBe(4)
    expect(behaviorIdOf(general(predicateOnly), null)).not.toBe(v3BehaviorId(general()))
  })

  it("when.value 右值动态引用 V4 谓词也切身份（左值仍是普通 V3 字段）", () => {
    const refs = [
      "$endPhase.ifBothEndNow.opponent.active.projectedHp",
      "$endPhase.ifBothEndNow.self.supports.321006.willTrigger",
      "$opponent.nextActive.hp",
      "$self.active.frozen",
      "$self.characters.withAura.hydro.count",
    ]
    for (const value of refs) {
      const plan = {
        ...BASE_PLAN,
        rules: [{
          when: [{ field: "self.active.hp", op: ">=", value }],
          then: { kind: "action", action: { type: "skill", skillDefId: 13071 } },
          reason: "右值引用",
        }],
      }
      expect(planFeaturesPresentIn(general(plan))).toEqual(["tacticalPredicates"])
      expect(behaviorIdVersionOfLayers(general(plan), null)).toBe(4)
      expect(behaviorIdOf(general(plan), null)).not.toBe(v3BehaviorId(general()))
    }
  })

  it("右值引用普通 V3 字段不触发 V4", () => {
    const plan = {
      ...BASE_PLAN,
      rules: [{
        when: [{ field: "self.active.hp", op: ">=", value: "$self.hand.count" }],
        then: { kind: "action", action: { type: "skill", skillDefId: 13071 } },
        reason: "右值引用 V3 字段",
      }],
    }
    expect(planFeaturesPresentIn(general(plan))).toEqual([])
    expect(behaviorIdOf(general(plan), null)).toBe(v3BehaviorId(general(plan)))
  })

  it("四组谓词各自可识别（含 anyOf 组内条件）", () => {
    const fields = [
      "opponent.nextActive.defId",
      "self.active.frozen",
      "opponent.characters.1307.canAct",
      "self.characters.withAura.hydro.count",
      "endPhase.ifBothEndNow.opponent.active.projectedHp",
      "endPhase.ifBothEndNow.self.supports.321006.willTrigger",
    ]
    for (const field of fields) {
      const plan = {
        ...BASE_PLAN,
        phases: [{ when: [{ field, op: "==", value: true }], allow: ["action"] }],
      }
      expect(planFeaturesPresentIn(general(plan))).toEqual(["tacticalPredicates"])
      expect(behaviorIdVersionOfLayers(general(plan), null)).toBe(4)
    }
    const anyOfPlan = {
      ...BASE_PLAN,
      rules: [{
        when: [{ anyOf: [{ field: "opponent.nextActive.hp", op: "<=", value: 3 }] }],
        then: { kind: "action", action: { type: "skill", skillDefId: 13071 } },
        reason: "析取组",
      }],
    }
    expect(planFeaturesPresentIn(general(anyOfPlan))).toEqual(["tacticalPredicates"])
  })

  it("不在 predicate 清单里的普通 when 字段不触发 V4（不误报）", () => {
    const ordinary = {
      ...BASE_PLAN,
      rules: [{ when: [{ field: "self.active.hp", op: "<=", value: 3 }], then: { kind: "action", action: { type: "skill", skillDefId: 13071 } }, reason: "x" }],
    }
    expect(planFeaturesPresentIn(general(ordinary))).toEqual([])
    expect(behaviorIdOf(general(ordinary), null)).toBe(v3BehaviorId(general(ordinary)))
  })

  it("**不扫散文**：reason / label 里出现谓词字符串不算字段引用", () => {
    const proseOnly = {
      ...BASE_PLAN,
      rules: [{
        when: [],
        then: { kind: "action", action: { type: "skill", skillDefId: 13071 } },
        reason: "对手 opponent.nextActive.hp <= 3 时用 endPhase.ifBothEndNow 算血",
      }],
      intents: [{ ...BASE_PLAN.intents[0], label: "opponent.nextActive.defId / self.active.frozen / $endPhase.ifBothEndNow" }],
    }
    expect(tacticalFieldPathsOf(proseOnly)).toEqual([])
    expect(behaviorIdOf(general(proseOnly), null)).toBe(v3BehaviorId(general()))
  })
})

function tacticalFieldPathsOf(plan: object): string[] {
  return v4FieldPathsPresentIn(general(plan)).filter((path) => path.startsWith("when:"))
}

describe("未知/未来 V4 字段：自动切版本并留下 impliedBy", () => {
  it("未知顶层键 ⇒ 版本 4，impliedBy 记录路径，身份与基线不同", () => {
    const plan = { ...BASE_PLAN, futureFeature: { x: 1 } }
    const derived = deriveV4RunConfigFromLayers(general(plan))
    expect(derived).not.toBeNull()
    expect(derived!.impliedBy).toEqual(["top:futureFeature"])
    expect(derived!.planFeatures).toEqual([])
    expect(behaviorIdOf(general(plan), null)).not.toBe(v3BehaviorId(general()))
    expect(deriveV4RunConfigFromLayers(general(plan))).not.toBeNull()
  })

  it("未知意图键 ⇒ 版本 4（impliedBy 记录 intents[] 路径）", () => {
    const plan = { ...BASE_PLAN, intents: [{ ...BASE_PLAN.intents[0], futureIntentFlag: true }] }
    const derived = deriveV4RunConfigFromLayers(general(plan))
    expect(derived!.impliedBy).toEqual(["intents[].futureIntentFlag"])
  })

  it("impliedBy 可显式声明，且参与哈希（与不声明不同）", () => {
    const a = v4Config({ planFeatures: [], impliedBy: ["top:x"] })
    const b = v4Config({ planFeatures: [], impliedBy: ["top:y"] })
    expect(v4BehaviorPayloadOf(general({ ...BASE_PLAN, x: 1 }), a)).not.toEqual(
      v4BehaviorPayloadOf(general({ ...BASE_PLAN, x: 1 }), b),
    )
  })
})

describe("显式配置：开关与预算全量入哈希", () => {
  const enabled = resolveTurnSolverOptions({ enabled: true, version: TURN_SOLVER_VERSION, maxDepth: 2, maxNodes: 16, maxBranches: 3 })

  it("同树同预算：当前求解器 on 不复用算法 1 的 on，V4 全关沿用 V3", () => {
    const algorithm1OnId = "1d28eb13ac62b468b1d93c1a8a3e3b3fbf4554a218143a54394fe26b2bd1dc33"
    const on = v4Config({ planFeatures: [], turnSolver: enabled })
    expect(behaviorIdOf(general(), on)).not.toBe(algorithm1OnId)
    expect(behaviorIdOf(general(), null)).toBe(PIN_GENERAL)
  })

  it("求解器开关不同 ⇒ 身份不同（同树）", () => {
    const off = v4Config({ planFeatures: ["onDefeatChooseActive"], turnSolver: TURN_SOLVER_DISABLED })
    const on = v4Config({ planFeatures: ["onDefeatChooseActive"], turnSolver: enabled })
    expect(behaviorIdOf(general(), off)).not.toBe(behaviorIdOf(general(), on))
    expect(turnSolverEnabledOf(off)).toBe(false)
    expect(turnSolverEnabledOf(on)).toBe(true)
    expect(turnSolverFingerprintOfRun(off)).not.toBe(turnSolverFingerprintOfRun(on))
  })

  it("求解器预算不同 ⇒ 身份不同（同树同开关）", () => {
    const base = v4Config({ planFeatures: [], turnSolver: enabled })
    const deeper = v4Config({ planFeatures: [], turnSolver: { ...enabled, maxDepth: 3 } })
    const wider = v4Config({ planFeatures: [], turnSolver: { ...enabled, maxBranches: 4 } })
    const ids = new Set([behaviorIdOf(general(), base), behaviorIdOf(general(), deeper), behaviorIdOf(general(), wider)])
    expect(ids.size).toBe(3)
  })

  it("关闭态惰性预算不影响身份（canonical 只留 enabled+version）", () => {
    const a = v4Config({ planFeatures: ["handPolicy"], turnSolver: { ...TURN_SOLVER_DISABLED } })
    const b = v4Config({ planFeatures: ["handPolicy"], turnSolver: { ...TURN_SOLVER_DISABLED, maxDepth: 1, maxNodes: 2, maxBranches: 1 } })
    expect(behaviorIdOf(general(), a)).toBe(behaviorIdOf(general(), b))
  })

  it("能力声明不同 ⇒ 身份不同（树里没有对应字段也一样）", () => {
    const a = v4Config({ planFeatures: ["handPolicy"] })
    const b = v4Config({ planFeatures: ["handPolicy", "tacticalPredicates"] })
    expect(behaviorIdOf(general(), a)).not.toBe(behaviorIdOf(general(), b))
  })

  it("显式配置与自动推导：能力相同则同身份，能力不同则不同", () => {
    const plan = { ...BASE_PLAN, handPolicy: { protect: [321006] } }
    const auto = behaviorIdOf(general(plan), null)
    const explicitSame = behaviorIdOf(general(plan), v4Config({ planFeatures: ["handPolicy"] }))
    const explicitMore = behaviorIdOf(general(plan), v4Config({ planFeatures: ["handPolicy", "tacticalPredicates"] }))
    expect(auto).toBe(explicitSame)
    expect(auto).not.toBe(explicitMore)
  })
})

describe("哈希输入结构（诊断面）", () => {
  it("payload 的 v3 分量就是 v3BehaviorId（同源，不复制白名单）", () => {
    const payload = v4BehaviorPayloadOf(general(), v4Config({ planFeatures: ["handPolicy"] }))
    expect(payload.v3).toBe(v3BehaviorId(general()))
    expect(payload.schema).toBe("v4-behavior-id/1")
  })

  it("extras 纳入 roles / chance，排除元数据", () => {
    const payload = v4BehaviorPayloadOf(general(), v4Config({ planFeatures: ["handPolicy"] }))
    const extras = payload.extras as { route: string; keys: Record<string, unknown> }[]
    expect(extras).toHaveLength(1)
    expect(Object.keys(extras[0]!.keys)).toEqual(["chance", "roles"])
    for (const metadata of ["planId", "author", "createdAt", "predictions", "sampling"]) {
      expect(Object.keys(extras[0]!.keys)).not.toContain(metadata)
    }
  })

  it("层序无关；重复 route 抛错", () => {
    const reversed: Layers = [...TWO_LAYERS].reverse()
    expect(behaviorIdOf(reversed, null)).toBe(behaviorIdOf(TWO_LAYERS, null))
    // V3 路径保持既有行为（v3BehaviorId 不校验 route 唯一性）；只有 V4 身份要求唯一
    expect(() => behaviorIdOf([{ route: "general", plan: BASE_PLAN }, { route: "general", plan: BASE_PLAN }], null))
      .not.toThrow()
    expect(() => behaviorIdOf(
      [{ route: "general", plan: BASE_PLAN }, { route: "general", plan: BASE_PLAN }],
      v4Config({ planFeatures: ["handPolicy"] }),
    )).toThrow(/重复的层 route/)
  })
})

describe("配置解析 fail closed", () => {
  it("空配置拒绝（必须走 V3）", () => {
    const parsed = parseV4RunConfig({ schema: V4_RUN_CONFIG_SCHEMA, planFeatures: [] })
    expect(parsed.config).toBeNull()
    expect(parsed.errors.join("\n")).toContain("没有启用任何能力")
  })

  it("未知键 / 错误 schema / 未知能力 / 重复能力 全部拒绝", () => {
    expect(parseV4RunConfig({ schema: V4_RUN_CONFIG_SCHEMA, planFeatures: ["handPolicy"], extra: 1 }).errors.join("\n"))
      .toContain("config.extra 是未知键")
    expect(parseV4RunConfig({ schema: "v5", planFeatures: ["handPolicy"] }).errors.join("\n")).toContain("config.schema")
    expect(parseV4RunConfig({ schema: V4_RUN_CONFIG_SCHEMA, planFeatures: ["nope"] }).errors.join("\n"))
      .toContain("未知能力")
    expect(parseV4RunConfig({ schema: V4_RUN_CONFIG_SCHEMA, planFeatures: ["handPolicy", "handPolicy"] }).errors.join("\n"))
      .toContain("重复声明")
  })

  it("impliedBy 校验：类型 / 空串 / 重复", () => {
    expect(parseV4RunConfig({ schema: V4_RUN_CONFIG_SCHEMA, planFeatures: [], impliedBy: "x" }).errors.join("\n"))
      .toContain("必须是字符串数组")
    expect(parseV4RunConfig({ schema: V4_RUN_CONFIG_SCHEMA, planFeatures: [], impliedBy: [""] }).errors.join("\n"))
      .toContain("非空字符串")
    expect(parseV4RunConfig({ schema: V4_RUN_CONFIG_SCHEMA, planFeatures: [], impliedBy: ["a", "a"] }).errors.join("\n"))
      .toContain("重复声明")
  })

  it("非法求解器配置向上传递错误（不静默接受）", () => {
    const parsed = parseV4RunConfig({
      schema: V4_RUN_CONFIG_SCHEMA,
      planFeatures: ["handPolicy"],
      turnSolver: { enabled: true, version: TURN_SOLVER_VERSION + 1, maxDepth: 1, maxNodes: 2, maxBranches: 1 },
    })
    expect(parsed.config).toBeNull()
    expect(parsed.errors.join("\n")).toContain("turnSolver.version")
  })

  it("resolveV4RunConfig：缺省 ⇒ null；非法 ⇒ 抛错", () => {
    expect(resolveV4RunConfig()).toBeNull()
    expect(resolveV4RunConfig(null)).toBeNull()
    expect(() => resolveV4RunConfig({ schema: "x" })).toThrow(/非法的 V4 运行配置/)
  })

  it("v4BehaviorId 对手搓的非法配置也拒绝", () => {
    const bogus = { schema: V4_RUN_CONFIG_SCHEMA, planFeatures: [], turnSolver: TURN_SOLVER_DISABLED } as unknown as V4RunConfigV1
    expect(() => behaviorIdOf(general(), bogus)).toThrow(/不合法/)
  })
})
