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
 * 公开导出面（barrel）自检：本目录的 `index.ts` 与 `plan-oneshot/index.ts` 的
 * `export *` 必须把文档承诺的入口全部暴露出来，且能端到端跑通
 * validate → normalize → id → evaluate 的调用顺序。
 */

import { describe, expect, it } from "vitest"
import * as api from "./index.js"
import * as planOneshot from "../index.js"

const VALUE_EXPORTS = [
  "validatePlanExpr",
  "planExprStaticTypeOf",
  "normalizePlanExpr",
  "canonicalPlanExprJsonOf",
  "planExprExpressionIdOf",
  "evaluatePlanExpr",
  "evaluatePlanExprDetailed",
  "playerPerspectiveResultOf",
  "createPlanFieldReader",
  "createOpeningMechanicReader",
  "createIntentReader",
  "createPlanExprContext",
  "createPlayerFieldView",
  "createOmniscientFieldView",
  "PlanExprContextError",
  "isPlanExprLayerKey",
  "activeIntentOf",
  "createIntentExprSnapshot",
  "createIntentExprSnapshots",
  "MAX_EXPR_DEPTH",
  "MAX_EXPR_NODES",
  "MAX_WEIGHTED_TERMS",
  "MAX_EXPR_JSON_BYTES",
  "PLAN_EXPR_SCHEMA",
  "PLAN_EXPR_KINDS",
  "PLAN_EXPR_COMPARE_OPS",
  "PLAN_EXPR_INTENT_PATHS",
  "PLAN_EXPR_ISSUE_CODES",
] as const

describe("plan expression component: 公开导出面", () => {
  it("本目录 index.ts 暴露全部文档入口", () => {
    for (const name of VALUE_EXPORTS) {
      expect({ name, present: name in api }).toEqual({ name, present: true })
    }
    expect(api.MAX_EXPR_DEPTH).toBe(16)
    expect(api.MAX_EXPR_NODES).toBe(128)
    expect(api.MAX_WEIGHTED_TERMS).toBe(32)
    expect(api.MAX_EXPR_JSON_BYTES).toBe(16384)
    expect(api.PLAN_EXPR_SCHEMA).toBe("plan-expr/1")
  })

  it("plan-oneshot 的 barrel 也带出同一批入口（`@gi-tcg/agent` 顶层可见）", () => {
    for (const name of VALUE_EXPORTS) {
      expect({ name, present: name in planOneshot }).toEqual({ name, present: true })
    }
    // 字段类型镜像的提炼结果同样公开（旧校验器与新组件共用）
    expect(typeof planOneshot.strictFieldType).toBe("function")
    expect(typeof planOneshot.isBooleanPlanField).toBe("function")
    expect(planOneshot.BOOLEAN_FIELD_PATTERNS.length).toBeGreaterThan(0)
  })

  it("端到端调用顺序：validate → normalize → expressionId → evaluate", () => {
    const ast: api.PlanExprNode = {
      kind: "weighted-sum",
      terms: [
        { weight: 2, value: { kind: "field", field: "round" } },
        { weight: 1, value: { kind: "indicator", condition: { kind: "compare", op: ">=", left: { kind: "mechanic", endpoint: "dealtR1" }, right: { kind: "literal", value: 2 } } } },
      ],
    }
    const validation = api.validatePlanExpr(ast, { forbidWinner: true, maxMechanicRound: 1 })
    expect(validation.issues).toEqual([])
    expect(validation.typedExpression?.type).toBe("number")
    const normalized = api.normalizePlanExpr(validation.normalizedExpression ?? ast)
    const id = api.planExprExpressionIdOf(normalized)
    expect(id).toMatch(/^[0-9a-f]{12}$/)

    const context = api.createPlanExprContext({ perspective: "player" })
    // 没有字段上下文 ⇒ 如实不可读（不补 0）
    expect(api.evaluatePlanExpr(normalized, context)).toEqual({
      status: "unavailable",
      perspective: "player",
      transferable: true,
      reason: "field-unavailable",
      path: "terms[0].value",
    })
  })
})

describe("plan expression component: opening-probe 复用面", () => {
  it("plan-oneshot barrel 暴露端点读取与回合映射（供 metric 层复用）", () => {
    expect(typeof planOneshot.isOpeningEndpointKey).toBe("function")
    expect(typeof planOneshot.openingEndpointValueOf).toBe("function")
    expect(typeof planOneshot.openingEndpointLastRoundOf).toBe("function")
    expect(planOneshot.openingEndpointLastRoundOf("dealtR1")).toBe(1)
    expect(planOneshot.openingEndpointLastRoundOf("skillUses:1:2:1-3")).toBe(3)
    expect(planOneshot.openingEndpointLastRoundOf("equipmentBefore:1:2:4")).toBe(3)
    expect(planOneshot.openingEndpointLastRoundOf("winner")).toBeNull()
  })

  it("字段视图与上下文可经公开面往返使用", () => {
    const view = api.createPlayerFieldView({
      state: { roundNumber: 1, currentTurn: 0, player: [{}, {}] } as never,
      side: 0,
      phaseId: null,
      actionsTakenThisTurn: 0,
      gameData: {} as never,
    })
    const context = api.createPlanExprContext({ fieldView: view })
    expect(context.perspective).toBe("player")
    expect(api.evaluatePlanExpr({ kind: "literal", value: 2 }, context)).toMatchObject({ status: "ok", value: 2 })
  })
})
