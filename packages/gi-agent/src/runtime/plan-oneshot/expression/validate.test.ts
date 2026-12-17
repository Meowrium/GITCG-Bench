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
import {
  MAX_EXPR_DEPTH,
  MAX_EXPR_JSON_BYTES,
  MAX_EXPR_NODES,
  MAX_WEIGHTED_TERMS,
  PLAN_EXPR_ISSUE_CODES,
  PLAN_EXPR_KINDS,
  type PlanExprJunctionNode,
  type PlanExprNode,
} from "./types.js"
import { openingEndpointLastRoundOf } from "../opening-probe.js"
import {
  canonicalPlanExprJsonOf,
  normalizePlanExpr,
  planExprExpressionIdOf,
  planExprStaticTypeOf,
  validatePlanExpr,
} from "./validate.js"

const OPTIONS = { forbidWinner: true } as const
/** 意图节点校验的最小选项（层必须显式给出） */
const V2_OPTIONS = { forbidWinner: true, planVersion: "GamePlanV2", layer: "general" } as const

function codesOf(input: unknown, options: Parameters<typeof validatePlanExpr>[1] = OPTIONS): string[] {
  return validatePlanExpr(input, options).issues.map((issue) => issue.code)
}

function pathsOf(input: unknown, options: Parameters<typeof validatePlanExpr>[1] = OPTIONS): string[] {
  return validatePlanExpr(input, options).issues.map((issue) => issue.path)
}

/** 所有合法节点各一份最小样例（覆盖"所有节点与类型"） */
const NODE_SAMPLES: readonly PlanExprNode[] = [
  { kind: "literal", value: 3 },
  { kind: "literal", value: -0 },
  { kind: "literal", value: true },
  { kind: "literal", value: "phase" },
  { kind: "field", field: "round" },
  { kind: "field", field: "self.characters.1602.alive" },
  { kind: "field", field: "phase" },
  { kind: "mechanic", endpoint: "dealtR1" },
  { kind: "mechanic", endpoint: "skillUses:1209:12091:1-2" },
  { kind: "legacy-when", when: [{ field: "round", op: ">=", value: 2 }] },
  { kind: "legacy-when", when: [{ field: "round", op: ">=", value: 2 }], mode: "any" },
  { kind: "intent", path: "active" },
  { kind: "intent", path: "activeId" },
  { kind: "intent", path: "actionsSinceEntry" },
  { kind: "intent", path: "scriptStepIndex" },
  { kind: "intent", path: "scriptAborted" },
  { kind: "intent-is", intentId: "burst" },
  { kind: "if", condition: { kind: "literal", value: true }, then: { kind: "literal", value: 1 }, else: { kind: "literal", value: 0 } },
  { kind: "not", operand: { kind: "literal", value: false } },
  { kind: "and", operands: [{ kind: "literal", value: true }, { kind: "literal", value: false }] },
  { kind: "or", operands: [{ kind: "literal", value: true }] },
  { kind: "compare", op: ">=", left: { kind: "field", field: "round" }, right: { kind: "literal", value: 1 } },
  { kind: "compare", op: "==", left: { kind: "field", field: "phase" }, right: { kind: "literal", value: "action" } },
  { kind: "add", operands: [{ kind: "literal", value: 1 }, { kind: "literal", value: 2 }] },
  { kind: "multiply", operands: [{ kind: "literal", value: 2 }, { kind: "literal", value: 3 }] },
  { kind: "min", operands: [{ kind: "literal", value: 2 }, { kind: "literal", value: 3 }] },
  { kind: "max", operands: [{ kind: "literal", value: 2 }, { kind: "literal", value: 3 }] },
  { kind: "subtract", left: { kind: "literal", value: 3 }, right: { kind: "literal", value: 1 } },
  { kind: "divide", left: { kind: "literal", value: 6 }, right: { kind: "literal", value: 3 } },
  { kind: "mod", left: { kind: "literal", value: 7 }, right: { kind: "literal", value: 4 } },
  { kind: "negate", operand: { kind: "literal", value: 2 } },
  { kind: "reciprocal", operand: { kind: "literal", value: 2 } },
  { kind: "abs", operand: { kind: "literal", value: -2 } },
  { kind: "clamp", value: { kind: "literal", value: 5 }, min: { kind: "literal", value: 0 }, max: { kind: "literal", value: 3 } },
  { kind: "indicator", condition: { kind: "literal", value: true } },
  { kind: "weighted-sum", terms: [{ weight: 2, value: { kind: "literal", value: 3 } }] },
]

/** 意图节点的样例需要 V2 选项；其余按普通指标选项 */
function optionsFor(node: PlanExprNode) {
  return node.kind === "intent" || node.kind === "intent-is" ? V2_OPTIONS : OPTIONS
}

describe("plan expression validation: 全部节点与静态类型", () => {
  it("每个合法节点样例都通过校验并给出正确的静态类型", () => {
    for (const node of NODE_SAMPLES) {
      const validation = validatePlanExpr(node, optionsFor(node))
      expect({ node, issues: validation.issues }).toEqual({ node, issues: [] })
      expect(validation.typedExpression?.type).toBe(planExprStaticTypeOf(node))
      expect(validation.normalizedExpression).toBeDefined()
    }
  })

  it("PLAN_EXPR_KINDS 覆盖样例里的每个 kind", () => {
    for (const kind of PLAN_EXPR_KINDS) {
      expect(NODE_SAMPLES.some((node) => node.kind === kind)).toBe(true)
    }
  })

  it("静态类型映射：field / mechanic / legacy-when / intent / if", () => {
    expect(planExprStaticTypeOf({ kind: "field", field: "round" })).toBe("number")
    expect(planExprStaticTypeOf({ kind: "field", field: "self.characters.1602.alive" })).toBe("boolean")
    expect(planExprStaticTypeOf({ kind: "field", field: "phase" })).toBe("string")
    expect(planExprStaticTypeOf({ kind: "mechanic", endpoint: "dealtR1" })).toBe("number")
    expect(planExprStaticTypeOf({ kind: "legacy-when" })).toBe("boolean")
    expect(planExprStaticTypeOf({ kind: "intent", path: "activeId" })).toBe("string")
    expect(planExprStaticTypeOf({ kind: "intent", path: "actionsSinceEntry" })).toBe("number")
    expect(
      planExprStaticTypeOf({ kind: "if", condition: { kind: "literal", value: true }, then: { kind: "literal", value: "x" }, else: { kind: "literal", value: "y" } }),
    ).toBe("string")
  })

  it("接受 PlanExprV1 外层（schema + expression），未知 schema 单独报错", () => {
    const ok = validatePlanExpr({ schema: "plan-expr/1", expression: { kind: "literal", value: 1 } }, OPTIONS)
    expect(ok.issues).toEqual([])
    expect(validatePlanExpr({ schema: "plan-expr/2", expression: { kind: "literal", value: 1 } }, OPTIONS).issues.map((i) => i.code)).toEqual([
      "unknown-schema",
    ])
    expect(codesOf({ schema: "plan-expr/1" })).toEqual(["empty-expression"])
    expect(codesOf({ schema: "plan-expr/1", expression: { kind: "literal", value: 1 }, extra: 1 })).toEqual(["unknown-key"])
  })
})

describe("plan expression validation: 形状与词表", () => {
  it("未知 kind", () => {
    const validation = validatePlanExpr({ kind: "runJavaScript" }, OPTIONS)
    expect(validation.issues).toHaveLength(1)
    expect(validation.issues[0]?.code).toBe("unknown-kind")
    expect(validation.issues[0]?.path).toBe("kind")
    expect(validation.typedExpression).toBeUndefined()
  })

  it("未知键按子路径报出", () => {
    const validation = validatePlanExpr({ kind: "literal", value: 1, extra: true }, OPTIONS)
    expect(validation.issues.map((i) => [i.path, i.code])).toEqual([["extra", "unknown-key"]])
    expect(validatePlanExpr({ kind: "not", operand: { kind: "literal", value: true }, foo: 1 }, OPTIONS).issues.map((i) => i.path)).toEqual([
      "foo",
    ])
  })

  it("非对象 / 缺 kind / 缺键", () => {
    expect(codesOf(null)).toEqual(["invalid-node"])
    expect(codesOf([])).toEqual(["invalid-node"])
    expect(codesOf("literal")).toEqual(["invalid-node"])
    expect(codesOf({})).toEqual(["invalid-node"])
    expect(codesOf({ kind: "literal" })).toEqual(["missing-key"])
    expect(pathsOf({ kind: "literal" })).toEqual(["value"])
    expect(codesOf({ kind: "and" })).toEqual(["missing-key"])
    expect(codesOf({ kind: "if", condition: { kind: "literal", value: true }, then: { kind: "literal", value: 1 } })).toEqual(["missing-key"])
    expect(codesOf({ kind: "clamp", value: { kind: "literal", value: 1 }, min: { kind: "literal", value: 0 } })).toEqual(["missing-key"])
    expect(codesOf({ kind: "weighted-sum", terms: [{ weight: 1 }] })).toEqual(["missing-key"])
  })

  it("成员类型错误", () => {
    expect(codesOf({ kind: "literal", value: null })).toEqual(["invalid-type"])
    expect(codesOf({ kind: "literal", value: [1] })).toEqual(["invalid-type"])
    expect(codesOf({ kind: "field", field: 5 })).toEqual(["invalid-type"])
    expect(codesOf({ kind: "mechanic", endpoint: 5 })).toEqual(["invalid-type"])
    expect(codesOf({ kind: "and", operands: "x" })).toEqual(["invalid-type"])
    expect(codesOf({ kind: "legacy-when", when: {} })).toEqual(["invalid-type"])
    expect(codesOf({ kind: "legacy-when", mode: "some" })).toEqual(["invalid-type"])
    expect(codesOf({ kind: "weighted-sum", terms: [{ weight: "1", value: { kind: "literal", value: 1 } }] })).toEqual(["invalid-type"])
    expect(codesOf({ kind: "intent", path: 3 }, V2_OPTIONS)).toEqual(["invalid-type"])
    expect(codesOf({ kind: "intent-is", intentId: "" }, V2_OPTIONS)).toEqual(["invalid-type"])
  })

  it("非有限常量", () => {
    expect(codesOf({ kind: "literal", value: Number.POSITIVE_INFINITY })).toEqual(["non-finite-literal"])
    expect(codesOf({ kind: "literal", value: Number.NaN })).toEqual(["non-finite-literal"])
    expect(
      codesOf({ kind: "weighted-sum", terms: [{ weight: Number.NaN, value: { kind: "literal", value: 1 } }] }),
    ).toEqual(["non-finite-literal"])
    expect(codesOf({ kind: "legacy-when", when: [{ field: "round", op: ">=", value: Number.POSITIVE_INFINITY }] })).toEqual([
      "non-finite-literal",
    ])
  })

  it("未知字段与未知端点", () => {
    const unknownField = validatePlanExpr({ kind: "field", field: "self.noSuchField" }, OPTIONS)
    expect(unknownField.issues.map((i) => [i.path, i.code])).toEqual([["field", "unknown-field"]])
    expect(validatePlanExpr({ kind: "field", field: "hand.hasCard.notAId" }, OPTIONS).issues.map((i) => i.code)).toEqual(["unknown-field"])
    const unknownEndpoint = validatePlanExpr({ kind: "mechanic", endpoint: "dealtR99" }, OPTIONS)
    expect(unknownEndpoint.issues.map((i) => [i.path, i.code])).toEqual([["endpoint", "unknown-endpoint"]])
    expect(codesOf({ kind: "mechanic", endpoint: "skillUses:1:2:3" })).toEqual(["unknown-endpoint"])
    expect(codesOf({ kind: "mechanic", endpoint: "winner" }, { forbidWinner: false })).toEqual([])
  })
})

describe("plan expression validation: 类型规则", () => {
  it("and / or 的空数组被拒收（空数组语义只留在 legacy-when）", () => {
    expect(codesOf({ kind: "and", operands: [] })).toEqual(["empty-operands"])
    expect(codesOf({ kind: "or", operands: [] })).toEqual(["empty-operands"])
    expect(codesOf({ kind: "legacy-when", when: [] })).toEqual([])
    expect(codesOf({ kind: "legacy-when" })).toEqual([])
  })

  it("add / multiply / min / max 要求非空", () => {
    for (const kind of ["add", "multiply", "min", "max"] as const) {
      expect(codesOf({ kind, operands: [] })).toEqual(["empty-operands"])
    }
  })

  it("weighted-sum 要求非空 terms 且至多 MAX_WEIGHTED_TERMS 项", () => {
    expect(codesOf({ kind: "weighted-sum", terms: [] })).toEqual(["empty-terms"])
    const maxTerms = Array.from({ length: MAX_WEIGHTED_TERMS }, () => ({ weight: 1, value: { kind: "literal" as const, value: 1 } }))
    expect(codesOf({ kind: "weighted-sum", terms: maxTerms })).toEqual([])
    const tooMany = [...maxTerms, { weight: 1, value: { kind: "literal" as const, value: 1 } }]
    expect(codesOf({ kind: "weighted-sum", terms: tooMany })).toEqual(["too-many-weighted-terms"])
  })

  it("布尔/数值算子的操作数类型", () => {
    expect(codesOf({ kind: "and", operands: [{ kind: "literal", value: 1 }] })).toEqual(["type-mismatch"])
    expect(codesOf({ kind: "or", operands: [{ kind: "literal", value: "x" }] })).toEqual(["type-mismatch"])
    expect(codesOf({ kind: "not", operand: { kind: "literal", value: 1 } })).toEqual(["type-mismatch"])
    expect(codesOf({ kind: "add", operands: [{ kind: "literal", value: true }] })).toEqual(["type-mismatch"])
    expect(codesOf({ kind: "multiply", operands: [{ kind: "literal", value: 1 }, { kind: "field", field: "phase" }] })).toEqual([
      "type-mismatch",
    ])
    expect(codesOf({ kind: "subtract", left: { kind: "literal", value: 1 }, right: { kind: "literal", value: false } })).toEqual([
      "type-mismatch",
    ])
    expect(codesOf({ kind: "divide", left: { kind: "field", field: "phase" }, right: { kind: "literal", value: 1 } })).toEqual([
      "type-mismatch",
    ])
    expect(codesOf({ kind: "mod", left: { kind: "literal", value: 1 }, right: { kind: "literal", value: "1" } })).toEqual(["type-mismatch"])
    expect(codesOf({ kind: "negate", operand: { kind: "literal", value: "1" } })).toEqual(["type-mismatch"])
    expect(codesOf({ kind: "reciprocal", operand: { kind: "literal", value: true } })).toEqual(["type-mismatch"])
    expect(codesOf({ kind: "abs", operand: { kind: "literal", value: "1" } })).toEqual(["type-mismatch"])
    expect(codesOf({ kind: "indicator", condition: { kind: "literal", value: 1 } })).toEqual(["type-mismatch"])
  })

  it("clamp 的三个输入都必须是 number", () => {
    expect(codesOf({ kind: "clamp", value: { kind: "literal", value: 1 }, min: { kind: "literal", value: true }, max: { kind: "literal", value: 2 } })).toEqual([
      "type-mismatch",
    ])
    expect(codesOf({ kind: "clamp", value: { kind: "literal", value: 1 }, min: { kind: "literal", value: 0 }, max: { kind: "field", field: "phase" } })).toEqual([
      "type-mismatch",
    ])
    // min > max 是**运行期**不可读（min/max 可以是任意子表达式），不在校验阶段拒绝
    expect(codesOf({ kind: "clamp", value: { kind: "literal", value: 1 }, min: { kind: "literal", value: 5 }, max: { kind: "literal", value: 2 } })).toEqual([])
  })

  it("compare：两侧类型必须一致，大小比较只接受 number", () => {
    const numRight = { kind: "literal" as const, value: 1 }
    expect(codesOf({ kind: "compare", op: ">", left: { kind: "literal", value: 1 }, right: numRight })).toEqual([])
    expect(codesOf({ kind: "compare", op: "==", left: { kind: "literal", value: "1" }, right: numRight })).toEqual(["compare-type-mismatch"])
    expect(codesOf({ kind: "compare", op: "!=", left: { kind: "literal", value: true }, right: numRight })).toEqual(["compare-type-mismatch"])
    expect(codesOf({ kind: "compare", op: "<", left: { kind: "literal", value: "a" }, right: { kind: "literal", value: "b" } })).toEqual([
      "compare-requires-number",
    ])
    expect(codesOf({ kind: "compare", op: "xor", left: numRight, right: numRight })).toEqual(["unknown-op"])
  })

  it("if：condition 必须 boolean，then/else 类型一致", () => {
    const cond = { kind: "literal" as const, value: true }
    expect(codesOf({ kind: "if", condition: { kind: "literal", value: 1 }, then: { kind: "literal", value: 1 }, else: { kind: "literal", value: 0 } })).toEqual([
      "type-mismatch",
    ])
    expect(codesOf({ kind: "if", condition: cond, then: { kind: "literal", value: 1 }, else: { kind: "literal", value: false } })).toEqual([
      "if-branch-type-mismatch",
    ])
    expect(codesOf({ kind: "if", condition: cond, then: { kind: "literal", value: "a" }, else: { kind: "literal", value: "b" } })).toEqual([])
  })

  it("intent 路径与 planVersion / layer 门槛", () => {
    expect(codesOf({ kind: "intent", path: "nope" }, V2_OPTIONS)).toEqual(["unknown-intent-path"])
    // V1 不接受意图节点
    expect(codesOf({ kind: "intent", path: "active" }, { forbidWinner: true, planVersion: "GamePlanV1", layer: "" })).toEqual([
      "intent-requires-v2",
    ])
    expect(codesOf({ kind: "intent-is", intentId: "a" }, { forbidWinner: true, planVersion: "GamePlanV1" })).toEqual(["intent-requires-v2"])
    // 层必须显式给出（不默认选 general 或判定层）
    expect(codesOf({ kind: "intent", path: "active" }, { forbidWinner: true, planVersion: "GamePlanV2" })).toEqual(["layer-required"])
    expect(codesOf({ kind: "intent", path: "active" }, { forbidWinner: true, planVersion: "GamePlanV2", layer: "single:main" })).toEqual([])
    expect(codesOf({ kind: "intent", path: "active" }, { forbidWinner: true, planVersion: "GamePlanV2", layer: "" })).toEqual([])
  })

  it("legacy-when 的成员形状（anyOf 不嵌套 / $field / 算子 / 值类型）", () => {
    expect(codesOf({ kind: "legacy-when", when: [{ anyOf: [{ field: "round", op: ">=", value: 1 }] }] })).toEqual([])
    expect(codesOf({ kind: "legacy-when", when: [{ anyOf: [{ anyOf: [] }] }] })).toEqual(["invalid-when"])
    expect(codesOf({ kind: "legacy-when", when: [{ anyOf: {} }] })).toEqual(["invalid-when"])
    expect(codesOf({ kind: "legacy-when", when: [null] })).toEqual(["invalid-when"])
    expect(codesOf({ kind: "legacy-when", when: [{ field: "self.nope", op: ">=", value: 1 }] })).toEqual(["unknown-field"])
    expect(codesOf({ kind: "legacy-when", when: [{ field: "round", op: ">=", value: "$self.nope" }] })).toEqual(["unknown-field"])
    expect(codesOf({ kind: "legacy-when", when: [{ field: "round", op: "=~", value: 1 }] })).toEqual(["unknown-op"])
    expect(codesOf({ kind: "legacy-when", when: [{ field: "round", op: ">=", value: null }] })).toEqual(["invalid-when-value"])
    expect(codesOf({ kind: "legacy-when", when: [{ field: "round", op: ">=", value: 1, extra: 1 }] })).toEqual(["unknown-key"])
    expect(codesOf({ kind: "legacy-when", when: [{ field: "round", op: ">=", value: "$round" }] })).toEqual([])
  })
})

describe("plan expression validation: 结构限制", () => {
  it(`深度上限 ${MAX_EXPR_DEPTH}`, () => {
    const nest = (count: number): PlanExprNode => {
      let node: PlanExprNode = { kind: "literal", value: true }
      for (let i = 0; i < count; i++) node = { kind: "not", operand: node }
      return node
    }
    // 15 层 not + 1 个字面量 = 深度 16（上限内）；16 层 = 17（超限）
    expect(codesOf(nest(MAX_EXPR_DEPTH - 1))).toEqual([])
    expect(codesOf(nest(MAX_EXPR_DEPTH))).toEqual(["too-deep"])
  })

  it(`节点上限 ${MAX_EXPR_NODES}`, () => {
    const literal = { kind: "literal" as const, value: 1 }
    expect(codesOf({ kind: "add", operands: Array.from({ length: MAX_EXPR_NODES - 1 }, () => literal) })).toEqual([])
    expect(codesOf({ kind: "add", operands: Array.from({ length: MAX_EXPR_NODES }, () => literal) })).toEqual(["too-many-nodes"])
  })

  it(`JSON 字节上限 ${MAX_EXPR_JSON_BYTES}`, () => {
    const big = "x".repeat(MAX_EXPR_JSON_BYTES + 1)
    const validation = validatePlanExpr({ kind: "literal", value: big }, OPTIONS)
    expect(validation.issues.map((i) => i.code)).toEqual(["json-too-large"])
  })

  it("循环引用 / 无 JSON 表示的输入不抛异常", () => {
    const cyclic: Record<string, unknown> = { kind: "literal" }
    cyclic.value = cyclic
    expect(codesOf(cyclic)).toEqual(["json-unserializable"])
    expect(codesOf({ kind: "literal", value: 10n })).toEqual(["json-unserializable"])
    expect(codesOf(undefined)).toEqual(["json-unserializable"])
    // 函数不是 JSON 标量：即使 JSON.stringify 会丢弃它，校验仍按原值拒收
    expect(codesOf({ kind: "literal", value: () => 1 })).toEqual(["invalid-type"])
  })

  it("选项自身非法一律 fail closed（不抛异常）", () => {
    const node = { kind: "literal", value: 1 }
    expect(codesOf(node, {} as never)).toEqual(["invalid-option"])
    expect(codesOf(node, { forbidWinner: true, maxMechanicRound: 0 })).toEqual(["invalid-option"])
    expect(codesOf(node, { forbidWinner: true, maxMechanicRound: 1.5 })).toEqual(["invalid-option"])
    expect(codesOf(node, { forbidWinner: true, planVersion: "GamePlanV9" as never })).toEqual(["invalid-option"])
    expect(codesOf(node, { forbidWinner: true, layer: "single:" })).toEqual(["invalid-layer"])
    expect(codesOf(node, { forbidWinner: true, layer: "portfolio" as never })).toEqual(["invalid-layer"])
  })
})

describe("plan expression validation: forbidWinner 与 maxMechanicRound 边界", () => {
  const at = (endpoint: string, maxMechanicRound: number, forbidWinner = false) =>
    codesOf({ kind: "mechanic", endpoint }, { forbidWinner, maxMechanicRound })

  it("forbidWinner 拒绝终局端点，false 时放行", () => {
    expect(codesOf({ kind: "mechanic", endpoint: "winner" }, { forbidWinner: true })).toEqual(["forbidden-endpoint"])
    expect(codesOf({ kind: "mechanic", endpoint: "winner" }, { forbidWinner: false })).toEqual([])
  })

  it("固定端点：R1 族 / R2 / R3 的回合上界", () => {
    for (const endpoint of ["dealtR1", "hurtR1", "actHpEndR1", "diceLeftR1", "diceUsableR1", "keptCardsPlayedR1", "actionsR1"]) {
      expect(at(endpoint, 1)).toEqual([])
    }
    expect(at("dealtR1", 1)).toEqual([])
    expect(at("chongyunEInR2", 1)).toEqual(["mechanic-round-exceeded"])
    expect(at("chongyunEInR2", 2)).toEqual([])
    expect(at("yelanBurstByT2End", 1)).toEqual(["mechanic-round-exceeded"])
    expect(at("yelanBurstByT2End", 2)).toEqual([])
    // "R3 之前"的既成事实：R2 末已可判定 ⇒ 上界 2
    expect(at("sayuWolfBeforeR3", 1)).toEqual(["mechanic-round-exceeded"])
    expect(at("sayuWolfBeforeR3", 2)).toEqual([])
    for (const endpoint of ["dealtThroughR3", "frostFieldAtR3Start", "sayuDealtThroughR3", "freezeR2R3"]) {
      expect(at(endpoint, 2)).toEqual(["mechanic-round-exceeded"])
      expect(at(endpoint, 3)).toEqual([])
    }
  })

  it("通用端点：窗口末回合 / beforeRound-1 / 声明回合", () => {
    // skillUses / reaction / damage 取窗口末回合
    expect(at("skillUses:1209:12091:1-2", 1)).toEqual(["mechanic-round-exceeded"])
    expect(at("skillUses:1209:12091:1-2", 2)).toEqual([])
    expect(at("reaction:106:opp:1-3", 2)).toEqual(["mechanic-round-exceeded"])
    expect(at("reaction:106:opp:1-3", 3)).toEqual([])
    expect(at("damage:1602:2-4", 3)).toEqual(["mechanic-round-exceeded"])
    expect(at("damage:1602:2-4", 4)).toEqual([])
    // equipmentBefore 取 beforeRound - 1
    expect(at("equipmentBefore:1602:311303:3", 1)).toEqual(["mechanic-round-exceeded"])
    expect(at("equipmentBefore:1602:311303:3", 2)).toEqual([])
    // combatStatus 取声明回合
    expect(at("combatStatus:111041:2", 1)).toEqual(["mechanic-round-exceeded"])
    expect(at("combatStatus:111041:2", 2)).toEqual([])
  })

  it("终局端点没有回合上界：给出 maxMechanicRound 时一律拒绝", () => {
    expect(at("winner", 9)).toEqual(["mechanic-round-exceeded"])
    expect(codesOf({ kind: "mechanic", endpoint: "winner" }, { forbidWinner: true, maxMechanicRound: 9 })).toEqual([
      "forbidden-endpoint",
    ])
  })
})

describe("plan expression validation: 畸形 JSON 不抛异常", () => {
  it("任意畸形输入只返回 issues", () => {
    const malformed: unknown[] = [
      null,
      undefined,
      true,
      0,
      "x",
      [],
      [1, 2, 3],
      {},
      { kind: null },
      { kind: 5 },
      { kind: "literal", value: { nested: true } },
      { kind: "and", operands: [null, undefined] },
      { kind: "if", condition: null, then: null, else: null },
      { kind: "weighted-sum", terms: [null, 5, "x"] },
      { kind: "compare" },
      { kind: "field" },
      { kind: "mechanic" },
      { kind: "intent" },
      { kind: "legacy-when", when: [[]] },
      { kind: "clamp", value: { kind: "literal", value: 1 } },
      { schema: "plan-expr/1", expression: null },
      { schema: null, expression: { kind: "literal", value: 1 } },
    ]
    for (const input of malformed) {
      expect(() => validatePlanExpr(input, OPTIONS)).not.toThrow()
      const validation = validatePlanExpr(input, OPTIONS)
      expect(validation.issues.length).toBeGreaterThan(0)
      for (const issue of validation.issues) {
        expect(typeof issue.path).toBe("string")
        expect(typeof issue.code).toBe("string")
        expect(issue.message.length).toBeGreaterThan(0)
      }
      expect(validation.typedExpression).toBeUndefined()
      expect(validation.normalizedExpression).toBeUndefined()
    }
  })

  it("非对象 options（undefined / null / 数组 / 标量）在 mechanic / intent 输入下不抛异常", () => {
    const inputs: unknown[] = [
      { kind: "mechanic", endpoint: "dealtR1" },
      { kind: "mechanic", endpoint: "winner" },
      { kind: "mechanic", endpoint: "skillUses:1209:12091:1-2" },
      { kind: "intent", path: "active" },
      { kind: "intent-is", intentId: "burst" },
      { kind: "and", operands: [{ kind: "intent", path: "activeId" }, { kind: "mechanic", endpoint: "winner" }] },
    ]
    const badOptions: unknown[] = [undefined, null, [], [true], "forbidWinner", 0, true, () => ({ forbidWinner: true })]
    for (const options of badOptions) {
      for (const input of inputs) {
        expect(() => validatePlanExpr(input, options as never)).not.toThrow()
        const validation = validatePlanExpr(input, options as never)
        // 失败关闭：只报 options 层面的 issue，不进入节点级校验（否则会读 undefined.forbidWinner）
        expect(validation.issues.map((issue) => issue.code)).toEqual(["invalid-option"])
        expect(validation.typedExpression).toBeUndefined()
        expect(validation.normalizedExpression).toBeUndefined()
      }
    }
    // 非对象 options 即便配合法输入也一律拒收（不静默按 forbidWinner=false 处理）；
    // 注意不能经 codesOf（它有 `= OPTIONS` 默认值，显式 undefined 会被默认值吃掉）
    expect(() => validatePlanExpr({ kind: "literal", value: 1 }, undefined as never)).not.toThrow()
    expect(validatePlanExpr({ kind: "literal", value: 1 }, undefined as never).issues.map((issue) => issue.code)).toEqual([
      "invalid-option",
    ])
  })

  it("V2 选项下的畸形输入同样不抛异常", () => {
    for (const input of [{ kind: "intent", path: "active" }, { kind: "intent-is", intentId: "x" }, { kind: "intent-is" }]) {
      expect(() => validatePlanExpr(input, V2_OPTIONS)).not.toThrow()
    }
  })
})

describe("plan expression validation: 规范化与表达式身份", () => {
  it("规范化只做 -0 归零与键排序，数组顺序不变", () => {
    const expression: PlanExprNode = {
      kind: "weighted-sum",
      terms: [
        { weight: 2, value: { kind: "literal", value: -0 } },
        { weight: 1, value: { kind: "field", field: "round" } },
      ],
    }
    const validation = validatePlanExpr(expression, OPTIONS)
    expect(validation.issues).toEqual([])
    const normalized = normalizePlanExpr(validation.normalizedExpression as PlanExprNode)
    expect(normalized.kind).toBe("weighted-sum")
    if (normalized.kind !== "weighted-sum") throw new Error("unreachable")
    // 不展开：仍是 weighted-sum，且 terms 顺序不变
    expect(normalized.terms).toHaveLength(2)
    expect(normalized.terms[0]?.weight).toBe(2)
    expect(normalized.terms[1]?.weight).toBe(1)
    const first = normalized.terms[0]?.value
    expect(first?.kind).toBe("literal")
    expect(Object.is((first as { value: number }).value, -0)).toBe(false)
    // 键排序：canonical JSON 的键按字母序
    const json = canonicalPlanExprJsonOf(expression)
    expect(json.startsWith('{"expression":')).toBe(true)
    expect(json.indexOf('"kind"')).toBeGreaterThan(json.indexOf('"expression"'))
    expect(json.indexOf('"schema"')).toBeGreaterThan(json.indexOf('"kind":"weighted-sum"') - 1)
  })

  it("normalizedExpression 当场就是规范化的（不靠调用方再 normalize 一次）", () => {
    // literal -0：返回的 normalizedExpression 里必须已经是 0（不是 -0）
    const zeroValidation = validatePlanExpr(
      { kind: "weighted-sum", terms: [{ weight: 1, value: { kind: "literal", value: -0 } }] },
      OPTIONS,
    )
    expect(zeroValidation.issues).toEqual([])
    const normalizedZero = zeroValidation.normalizedExpression
    expect(normalizedZero).toBeDefined()
    if (normalizedZero === undefined || normalizedZero.kind !== "weighted-sum") throw new Error("expected weighted-sum")
    const termValue = normalizedZero.terms[0]?.value
    expect(termValue?.kind).toBe("literal")
    // 直接读返回值：没有经过 normalizePlanExpr
    expect(Object.is((termValue as { value: number }).value, -0)).toBe(false)
    expect((termValue as { value: number }).value).toBe(0)
    // typedExpression.node 与 normalizedExpression 是同一份规范化结果
    expect(zeroValidation.typedExpression?.node).toBe(normalizedZero)

    // 对象键序：compare 的三个键按字母序（kind, left, op, right）
    const compareValidation = validatePlanExpr(
      { op: ">=", right: { value: 1, kind: "literal" }, kind: "compare", left: { field: "round", kind: "field" } },
      OPTIONS,
    )
    const normalizedCompare = compareValidation.normalizedExpression
    expect(normalizedCompare).toBeDefined()
    expect(Object.keys(normalizedCompare as object)).toEqual(["kind", "left", "op", "right"])
    expect(Object.keys((normalizedCompare as { left: object }).left)).toEqual(["field", "kind"])
    // 嵌套 weighted-sum 的项键序也规范化，但项顺序不变
    const nested = validatePlanExpr(
      {
        kind: "weighted-sum",
        terms: [
          { value: { kind: "field", field: "round" }, weight: 2 },
          { weight: 1, value: { kind: "literal", value: 1 } },
        ],
      },
      OPTIONS,
    )
    const normalizedNested = nested.normalizedExpression
    if (normalizedNested === undefined || normalizedNested.kind !== "weighted-sum") throw new Error("expected weighted-sum")
    expect(Object.keys(normalizedNested)).toEqual(["kind", "terms"])
    expect(Object.keys(normalizedNested.terms[0] ?? {})).toEqual(["value", "weight"])
    expect(normalizedNested.terms.map((term) => term.value.kind)).toEqual(["field", "literal"])
    expect(normalizedNested.terms.map((term) => term.weight)).toEqual([2, 1])
  })

  it("规范化对键插入顺序不敏感（跨进程一致的身份）", () => {
    const a = validatePlanExpr({ kind: "compare", op: ">=", left: { kind: "field", field: "round" }, right: { kind: "literal", value: 1 } }, OPTIONS)
    const b = validatePlanExpr({ right: { value: 1, kind: "literal" }, op: ">=", kind: "compare", left: { field: "round", kind: "field" } }, OPTIONS)
    expect(a.issues).toEqual([])
    expect(b.issues).toEqual([])
    expect(canonicalPlanExprJsonOf(a.normalizedExpression as PlanExprNode)).toBe(
      canonicalPlanExprJsonOf(b.normalizedExpression as PlanExprNode),
    )
    expect(planExprExpressionIdOf(a.normalizedExpression as PlanExprNode)).toBe(
      planExprExpressionIdOf(b.normalizedExpression as PlanExprNode),
    )
  })

  it("expressionId = sha256(canonical).slice(0, 12)，数组顺序进入身份", () => {
    const ordered = validatePlanExpr(
      { kind: "weighted-sum", terms: [{ weight: 1, value: { kind: "literal", value: 1 } }, { weight: 2, value: { kind: "literal", value: 2 } }] },
      OPTIONS,
    )
    const reordered = validatePlanExpr(
      { kind: "weighted-sum", terms: [{ weight: 2, value: { kind: "literal", value: 2 } }, { weight: 1, value: { kind: "literal", value: 1 } }] },
      OPTIONS,
    )
    const id = planExprExpressionIdOf(ordered.normalizedExpression as PlanExprNode)
    expect(id).toMatch(/^[0-9a-f]{12}$/)
    expect(id).toBe(planExprExpressionIdOf(ordered.normalizedExpression as PlanExprNode))
    expect(id).not.toBe(planExprExpressionIdOf(reordered.normalizedExpression as PlanExprNode))
    // schema 参与身份：同一节点按 PlanExprV1 外层与裸节点得到同一 id
    expect(planExprExpressionIdOf({ schema: "plan-expr/1", expression: ordered.normalizedExpression as PlanExprNode })).toBe(id)
  })
})

describe("plan expression validation: 机制回合映射的单一来源", () => {
  it("固定端点与通用端点共用 opening-probe 的 openingEndpointLastRoundOf", () => {
    // 固定端点
    expect(openingEndpointLastRoundOf("dealtR1")).toBe(1)
    expect(openingEndpointLastRoundOf("actionsR1")).toBe(1)
    expect(openingEndpointLastRoundOf("chongyunEInR2")).toBe(2)
    expect(openingEndpointLastRoundOf("yelanBurstByT2End")).toBe(2)
    expect(openingEndpointLastRoundOf("sayuWolfBeforeR3")).toBe(2)
    expect(openingEndpointLastRoundOf("dealtThroughR3")).toBe(3)
    expect(openingEndpointLastRoundOf("frostFieldAtR3Start")).toBe(3)
    expect(openingEndpointLastRoundOf("freezeR2R3")).toBe(3)
    expect(openingEndpointLastRoundOf("sayuDealtThroughR3")).toBe(3)
    // 终局端点没有回合上界
    expect(openingEndpointLastRoundOf("winner")).toBeNull()
    // 通用端点：窗口末回合 / beforeRound-1 / 声明回合
    expect(openingEndpointLastRoundOf("skillUses:1209:12091:1-2")).toBe(2)
    expect(openingEndpointLastRoundOf("reaction:106:opp:2-3")).toBe(3)
    expect(openingEndpointLastRoundOf("damage:1209:1-4")).toBe(4)
    expect(openingEndpointLastRoundOf("equipmentBefore:1209:311303:3")).toBe(2)
    expect(openingEndpointLastRoundOf("combatStatus:111041:2")).toBe(2)
  })

  it("校验器对每个端点的判定 = 该共享映射（不存在第二套窗口解释）", () => {
    const endpoints = [
      "dealtR1",
      "hurtR1",
      "actHpEndR1",
      "diceLeftR1",
      "diceUsableR1",
      "keptCardsPlayedR1",
      "actionsR1",
      "chongyunEInR2",
      "yelanBurstByT2End",
      "sayuWolfBeforeR3",
      "dealtThroughR3",
      "frostFieldAtR3Start",
      "freezeR2R3",
      "sayuDealtThroughR3",
      "skillUses:1209:12091:1-2",
      "reaction:106:opp:2-3",
      "damage:1209:1-4",
      "equipmentBefore:1209:311303:3",
      "combatStatus:111041:2",
    ] as const
    for (const endpoint of endpoints) {
      const lastRound = openingEndpointLastRoundOf(endpoint)
      expect(lastRound, endpoint).not.toBeNull()
      if (lastRound === null) continue
      // 上界 = 最后可读回合 ⇒ 恰好放行
      expect(codesOf({ kind: "mechanic", endpoint }, { forbidWinner: false, maxMechanicRound: lastRound }), endpoint).toEqual([])
      // 少一个回合 ⇒ 拒绝（R1 端点没有更小的合法正上界）
      if (lastRound > 1) {
        expect(codesOf({ kind: "mechanic", endpoint }, { forbidWinner: false, maxMechanicRound: lastRound - 1 }), endpoint).toEqual([
          "mechanic-round-exceeded",
        ])
      }
    }
  })
})

// ── 本轮新增：公开递归入口的有界预检（超限抛 RangeError）────────────────────

describe("plan expression validation: 公开递归入口的有界结构预检", () => {
  function nestedNot(depth: number): PlanExprNode {
    let node: PlanExprNode = { kind: "literal", value: true }
    for (let i = 1; i < depth; i++) node = { kind: "not", operand: node }
    return node
  }

  it("normalizePlanExpr / canonicalPlanExprJsonOf / planExprStaticTypeOf 对超深输入抛 RangeError", () => {
    const deep = nestedNot(MAX_EXPR_DEPTH + 1)
    expect(() => normalizePlanExpr(deep)).toThrow(RangeError)
    expect(() => canonicalPlanExprJsonOf(deep)).toThrow(RangeError)
    expect(() => planExprStaticTypeOf(deep)).toThrow(RangeError)
    expect(() => normalizePlanExpr(deep)).toThrow(/MAX_EXPR_DEPTH/)
    // 预算内的同一形状正常
    const withinBudget = nestedNot(MAX_EXPR_DEPTH)
    expect(() => normalizePlanExpr(withinBudget)).not.toThrow()
    expect(planExprStaticTypeOf(withinBudget)).toBe("boolean")
  })

  it("超节点数抛 RangeError", () => {
    const wide: PlanExprNode = { kind: "add", operands: Array.from({ length: MAX_EXPR_NODES }, () => ({ kind: "literal", value: 1 })) }
    expect(() => normalizePlanExpr(wide)).toThrow(RangeError)
    expect(() => canonicalPlanExprJsonOf(wide)).toThrow(/MAX_EXPR_NODES/)
    expect(() => planExprStaticTypeOf(wide)).toThrow(RangeError)
  })

  it("非有限数抛 RangeError（不静默转 null）", () => {
    const nonFinite: PlanExprNode = { kind: "literal", value: Number.POSITIVE_INFINITY }
    expect(() => normalizePlanExpr(nonFinite)).toThrow(RangeError)
    expect(() => normalizePlanExpr(nonFinite)).toThrow(/non-finite/)
    expect(() => planExprExpressionIdOf(nonFinite)).toThrow(RangeError)
    expect(() => planExprStaticTypeOf({ kind: "weighted-sum", terms: [{ weight: Number.NaN, value: { kind: "literal", value: 1 } }] })).toThrow(
      /non-finite/,
    )
  })

  it("环 / 共享引用抛 RangeError（JSON 树约定）", () => {
    const cyclic: Record<string, unknown> = { kind: "not" }
    cyclic.operand = cyclic
    expect(() => normalizePlanExpr(cyclic as unknown as PlanExprNode)).toThrow(/cyclic or shared reference/)
    const shared: PlanExprNode = { kind: "literal", value: true }
    const dag: PlanExprNode = { kind: "and", operands: [shared, shared] }
    expect(() => normalizePlanExpr(dag)).toThrow(RangeError)
  })

  it("validatePlanExpr 逐节点重建 AST，输入中的共享引用不会留到规范化阶段", () => {
    const shared: PlanExprNode = { kind: "literal", value: true }
    const dag: PlanExprNode = { kind: "and", operands: [shared, shared] }
    expect(() => validatePlanExpr(dag, OPTIONS)).not.toThrow()
    const validation = validatePlanExpr(dag, OPTIONS)
    expect(validation.issues).toEqual([])
    const normalized = validation.normalizedExpression as PlanExprJunctionNode
    expect(normalized.operands).toHaveLength(2)
    expect(normalized.operands[0]).not.toBe(normalized.operands[1])
  })

  it("validatePlanExpr 自身的输出可直接喂给这些入口（无 RangeError）", () => {
    const validation = validatePlanExpr(
      { kind: "weighted-sum", terms: [{ weight: 1, value: { kind: "field", field: "round" } }] },
      OPTIONS,
    )
    expect(validation.issues).toEqual([])
    expect(() => normalizePlanExpr(validation.normalizedExpression as PlanExprNode)).not.toThrow()
    expect(() => planExprExpressionIdOf(validation.normalizedExpression as PlanExprNode)).not.toThrow()
  })
})

describe("plan expression validation: equipmentBefore 的死窗口", () => {
  it("beforeRound = 1 静态拒收（opening-outcome 恒 null）", () => {
    const validation = validatePlanExpr({ kind: "mechanic", endpoint: "equipmentBefore:1602:311303:1" }, { forbidWinner: false })
    expect(validation.issues.map((issue) => [issue.path, issue.code])).toEqual([
      ["endpoint", "invalid-mechanic-window"],
    ])
    expect(codesOf({ kind: "mechanic", endpoint: "equipmentBefore:1602:311303:0" }, { forbidWinner: false })).toEqual([
      "invalid-mechanic-window",
    ])
  })

  it("beforeRound = 2 放行（上界 = 1）", () => {
    expect(codesOf({ kind: "mechanic", endpoint: "equipmentBefore:1602:311303:2" }, { forbidWinner: false })).toEqual([])
    expect(
      codesOf({ kind: "mechanic", endpoint: "equipmentBefore:1602:311303:2" }, { forbidWinner: false, maxMechanicRound: 1 }),
    ).toEqual([])
  })
})

describe("plan expression validation: 问题码与共享字段表", () => {
  it("validatePlanExpr 只产出 PLAN_EXPR_ISSUE_CODES 内的码", () => {
    const inputs: unknown[] = [
      null,
      {},
      { kind: "nope" },
      { kind: "literal", value: Number.NaN },
      { kind: "and", operands: [] },
      { kind: "field", field: "self.nope" },
      { kind: "mechanic", endpoint: "nope" },
      { kind: "mechanic", endpoint: "equipmentBefore:1:2:1" },
      { kind: "weighted-sum", terms: [] },
      { kind: "intent", path: "active" },
      { kind: "if", condition: { kind: "literal", value: 1 }, then: { kind: "literal", value: 1 }, else: { kind: "literal", value: 2 } },
      { schema: "plan-expr/9", expression: { kind: "literal", value: 1 } },
    ]
    const known = new Set<string>(PLAN_EXPR_ISSUE_CODES)
    const seen = new Set<string>()
    for (const input of inputs) {
      for (const issue of validatePlanExpr(input, OPTIONS).issues) {
        expect(known.has(issue.code)).toBe(true)
        seen.add(issue.code)
      }
    }
    // 覆盖到本轮新增的两个码
    expect(seen.has("invalid-mechanic-window")).toBe(true)
    expect(seen.size).toBeGreaterThan(3)
  })
})

describe("plan expression validation: 深度记账与预检一致（合法输入不被 RangeError 误伤）", () => {
  /** depth 层 if 链（每层 then 指向下一层，else 为字面量） */
  function nestedIf(depth: number): PlanExprNode {
    let node: PlanExprNode = { kind: "literal", value: 1 }
    for (let i = 1; i < depth; i++) {
      node = { kind: "if", condition: { kind: "literal", value: true }, then: node, else: { kind: "literal", value: 0 } }
    }
    return node
  }

  /** depth 层 weighted-sum 链（每层 value 指向下一层） */
  function nestedWeightedSum(depth: number): PlanExprNode {
    let node: PlanExprNode = { kind: "literal", value: 1 }
    for (let i = 1; i < depth; i++) {
      node = { kind: "weighted-sum", terms: [{ weight: 1, value: node }] }
    }
    return node
  }

  it("if 链：深度 16 校验通过且各公开入口不抛；深度 17 报 too-deep", () => {
    expect(codesOf(nestedIf(MAX_EXPR_DEPTH))).toEqual([])
    const validation = validatePlanExpr(nestedIf(MAX_EXPR_DEPTH), OPTIONS)
    expect(() => normalizePlanExpr(validation.normalizedExpression as PlanExprNode)).not.toThrow()
    expect(() => planExprExpressionIdOf(validation.normalizedExpression as PlanExprNode)).not.toThrow()
    expect(codesOf(nestedIf(MAX_EXPR_DEPTH + 1))).toEqual(["too-deep"])
  })

  it("weighted-sum 链：深度 16 校验通过且各公开入口不抛；深度 17 报 too-deep", () => {
    expect(codesOf(nestedWeightedSum(MAX_EXPR_DEPTH))).toEqual([])
    const validation = validatePlanExpr(nestedWeightedSum(MAX_EXPR_DEPTH), OPTIONS)
    expect(() => normalizePlanExpr(validation.normalizedExpression as PlanExprNode)).not.toThrow()
    expect(() => canonicalPlanExprJsonOf(validation.normalizedExpression as PlanExprNode)).not.toThrow()
    expect(codesOf(nestedWeightedSum(MAX_EXPR_DEPTH + 1))).toEqual(["too-deep"])
  })

  it("节点数边界：128 个节点可校验并规范化；129 个报 too-many-nodes", () => {
    const literal = { kind: "literal" as const, value: 1 }
    // 1 个 add + 127 个字面量 = 128 个节点
    const ok: PlanExprNode = { kind: "add", operands: Array.from({ length: MAX_EXPR_NODES - 1 }, () => literal) }
    expect(codesOf(ok)).toEqual([])
    const validation = validatePlanExpr(ok, OPTIONS)
    expect(() => normalizePlanExpr(validation.normalizedExpression as PlanExprNode)).not.toThrow()
    const tooMany: PlanExprNode = { kind: "add", operands: Array.from({ length: MAX_EXPR_NODES }, () => literal) }
    expect(codesOf(tooMany)).toEqual(["too-many-nodes"])
  })
})
