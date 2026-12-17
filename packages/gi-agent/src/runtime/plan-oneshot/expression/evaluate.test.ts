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
import type { OpeningOutcomeRow } from "../opening-outcome.js"
import type { PlanFieldContext, PbViewState } from "../fields.js"
import type { PlanIntentV2 } from "../game-plan-v2.js"
import type { IntentSlotState } from "../intent-machine.js"
import { createIntentExprSnapshot } from "./v2-context.js"
import { createPlanExprContext, createOmniscientFieldView, createPlayerFieldView } from "./adapters.js"
import { evaluatePlanExpr, evaluatePlanExprDetailed, playerPerspectiveResultOf } from "./evaluate.js"
import { MAX_EXPR_NODES, type PlanExprContext, type PlanExprNode, type PlanExprResult, type PlanIntentExprSnapshot } from "./types.js"

// ── 桩数据（显式构造，不读对手手牌）────────────────────────────────────

function fieldContextOf(overrides: Partial<PlanFieldContext> = {}): PlanFieldContext {
  const state = {
    roundNumber: 2,
    currentTurn: 0,
    player: [
      {
        activeCharacterId: -500000,
        character: [
          {
            id: -500000,
            definitionId: 1602,
            health: 5,
            energy: 1,
            maxEnergy: 2,
            aura: 0,
            defeated: false,
            entity: [],
          },
        ],
        dice: [6, 6, 8, 8],
        handCard: [{}, {}],
        summon: [],
        support: [],
        declaredEnd: false,
      },
      {
        character: [],
        dice: [0],
        handCard: [{}],
        summon: [],
        support: [],
        declaredEnd: false,
      },
    ],
  } as unknown as PbViewState
  return {
    state,
    side: 0,
    phaseId: "action",
    actionsTakenThisTurn: 1,
    gameData: {} as PlanFieldContext["gameData"],
    ...overrides,
  }
}

function basicContext(overrides: Partial<Parameters<typeof createPlanExprContext>[0]> = {}): PlanExprContext {
  return createPlanExprContext({ fieldView: createPlayerFieldView(fieldContextOf()), ...overrides })
}

const INTENT: PlanIntentV2 = {
  id: "burst",
  entry_priority: 10,
  rules: [],
  script: { steps: [{ then: { action_case: "declareEnd" }, reason: "stub" }] },
}

const NO_SCRIPT_INTENT: PlanIntentV2 = { id: "poke", entry_priority: 5, rules: [] }

const ACTIVE_SLOT: IntentSlotState = { currentIntentId: "burst", actionsSinceEntry: 2, scriptStepIndex: 1, scriptAborted: false }
const INACTIVE_SLOT: IntentSlotState = { currentIntentId: null, actionsSinceEntry: 0, scriptStepIndex: 0, scriptAborted: false }

function snapshotOf(slot: IntentSlotState, intents: readonly PlanIntentV2[] = [INTENT, NO_SCRIPT_INTENT], layer: PlanIntentExprSnapshot["layer"] = "general"): PlanIntentExprSnapshot | undefined {
  return createIntentExprSnapshot({ layer, slot, intents })
}

function v2Context(
  slot: IntentSlotState = ACTIVE_SLOT,
  options: { layer?: PlanIntentExprSnapshot["layer"]; intentLayer?: PlanIntentExprSnapshot["layer"] } = {},
): PlanExprContext {
  const layer = options.layer ?? "general"
  const intent = snapshotOf(slot, [INTENT, NO_SCRIPT_INTENT], layer)
  // 层绑定：上下文声明的层默认与快照层一致（不一致的用例单独构造上下文）
  return createPlanExprContext({
    fieldView: createPlayerFieldView(fieldContextOf()),
    intent,
    intentLayer: options.intentLayer ?? layer,
  })
}

/** 取不可读原因（断言辅助：让失败信息更短） */
function reasonOf(result: PlanExprResult): string {
  return result.status === "unavailable" ? result.reason : "ok"
}

const lit = (value: number | boolean | string): PlanExprNode => ({ kind: "literal", value })

// ── 叶子节点 ─────────────────────────────────────────────────────────

describe("plan expression evaluation: 叶子节点", () => {
  it("literal：三种类型", () => {
    const ctx = basicContext()
    expect(evaluatePlanExpr(lit(3), ctx)).toEqual({ status: "ok", perspective: "player", transferable: true, type: "number", value: 3 })
    expect(evaluatePlanExpr(lit(true), ctx)).toEqual({ status: "ok", perspective: "player", transferable: true, type: "boolean", value: true })
    expect(evaluatePlanExpr(lit("action"), ctx)).toEqual({ status: "ok", perspective: "player", transferable: true, type: "string", value: "action" })
  })

  it("literal：-0 归零、非有限数不可读", () => {
    const ctx = basicContext()
    const zero = evaluatePlanExpr(lit(-0), ctx)
    expect(zero.status).toBe("ok")
    expect(Object.is((zero as { value: number }).value, -0)).toBe(false)
    expect(reasonOf(evaluatePlanExpr(lit(Number.NaN), ctx))).toBe("non-finite-result")
    expect(reasonOf(evaluatePlanExpr(lit(Number.POSITIVE_INFINITY), ctx))).toBe("non-finite-result")
  })

  it("field：数值 / 布尔 / 字符串；读不到 ⇒ field-unavailable（不补 0/false）", () => {
    const ctx = basicContext()
    expect(evaluatePlanExpr({ kind: "field", field: "round" }, ctx)).toEqual({
      status: "ok",
      perspective: "player",
      transferable: true,
      type: "number",
      value: 2,
    })
    expect(evaluatePlanExpr({ kind: "field", field: "self.active.hp" }, ctx)).toEqual({
      status: "ok",
      perspective: "player",
      transferable: true,
      type: "number",
      value: 5,
    })
    expect(evaluatePlanExpr({ kind: "field", field: "self.characters.1602.alive" }, ctx)).toEqual({
      status: "ok",
      perspective: "player",
      transferable: true,
      type: "boolean",
      value: true,
    })
    expect(evaluatePlanExpr({ kind: "field", field: "phase" }, ctx)).toEqual({
      status: "ok",
      perspective: "player",
      transferable: true,
      type: "string",
      value: "action",
    })
    // self.firstMoverThisRound 依赖回合开始快照：桩里没有 ⇒ undefined ⇒ 不可读
    const unreadable = evaluatePlanExpr({ kind: "field", field: "self.firstMoverThisRound" }, ctx)
    expect(unreadable).toEqual({ status: "unavailable", perspective: "player", transferable: true, reason: "field-unavailable", path: "" })
  })

  it("field：运行期类型与静态声明不符 ⇒ runtime-type-mismatch", () => {
    const ctx = createPlanExprContext({ fieldView: createPlayerFieldView(fieldContextOf()) })
    const overridden: PlanExprContext = { ...ctx, readField: () => 5 }
    expect(reasonOf(evaluatePlanExpr({ kind: "field", field: "phase" }, overridden))).toBe("runtime-type-mismatch")
    expect(reasonOf(evaluatePlanExpr({ kind: "field", field: "round" }, { ...ctx, readField: () => "2" }))).toBe(
      "runtime-type-mismatch",
    )
  })

  it("mechanic：数值 / null ⇒ mechanic-unavailable / 非有限 ⇒ non-finite-result", () => {
    const row = {
      side: 0,
      dealtR1: 3,
      mechanics: {
        dealtThroughR3: 7,
        dealtByRound: [],
        chongyunEInR2: null,
        frostFieldAtR3Start: null,
        sayuWolfBeforeR3: 0,
        sayuDealtThroughR3: 0,
        freezeR2R3: null,
        yelanBurstByT2End: null,
      },
    } as unknown as OpeningOutcomeRow
    const ctx = createPlanExprContext({ perspective: "player", mechanicsRow: row })
    expect(evaluatePlanExpr({ kind: "mechanic", endpoint: "dealtR1" }, ctx)).toEqual({
      status: "ok",
      perspective: "player",
      transferable: true,
      type: "number",
      value: 3,
    })
    // 通用端点没有 facts ⇒ null（不可读，不是 0）
    expect(evaluatePlanExpr({ kind: "mechanic", endpoint: "skillUses:1209:12091:1-2" }, ctx)).toEqual({
      status: "unavailable",
      perspective: "player",
      transferable: true,
      reason: "mechanic-unavailable",
      path: "",
    })
    const infinite: PlanExprContext = { ...ctx, readMechanic: () => Number.POSITIVE_INFINITY }
    expect(reasonOf(evaluatePlanExpr({ kind: "mechanic", endpoint: "dealtR1" }, infinite))).toBe("non-finite-result")
  })
})

// ── legacy-when ──────────────────────────────────────────────────────

describe("plan expression evaluation: legacy-when", () => {
  const legacy = (when: unknown, mode?: "all" | "any"): PlanExprNode =>
    ({ kind: "legacy-when", when, ...(mode === undefined ? {} : { mode }) }) as PlanExprNode

  it("合法 true / false（all 缺省、any 显式）", () => {
    const ctx = basicContext()
    expect(evaluatePlanExpr(legacy([{ field: "round", op: ">=", value: 2 }]), ctx)).toMatchObject({ status: "ok", value: true })
    expect(evaluatePlanExpr(legacy([{ field: "round", op: ">=", value: 3 }]), ctx)).toMatchObject({ status: "ok", value: false })
    expect(evaluatePlanExpr(legacy([{ field: "round", op: ">=", value: 3 }], "any"), ctx)).toMatchObject({ status: "ok", value: false })
    expect(
      evaluatePlanExpr(
        legacy(
          [
            { field: "round", op: ">=", value: 3 },
            { anyOf: [{ field: "self.active.hp", op: "==", value: 5 }, { field: "round", op: "==", value: 9 }] },
          ],
          "any",
        ),
        ctx,
      ),
    ).toMatchObject({ status: "ok", value: true })
  })

  it("空数组：all = true、any = false（旧谓词语义原样保留）", () => {
    const ctx = basicContext()
    expect(evaluatePlanExpr(legacy([]), ctx)).toMatchObject({ status: "ok", value: true })
    expect(evaluatePlanExpr(legacy(undefined), ctx)).toMatchObject({ status: "ok", value: true })
    expect(evaluatePlanExpr(legacy([], "any"), ctx)).toMatchObject({ status: "ok", value: false })
    expect(evaluatePlanExpr({ kind: "legacy-when", mode: "any" }, ctx)).toMatchObject({ status: "ok", value: false })
  })

  it("$field 动态引用", () => {
    const ctx = basicContext()
    expect(evaluatePlanExpr(legacy([{ field: "self.active.hp", op: "<=", value: "$self.characters.1602.hp" }]), ctx)).toMatchObject({
      status: "ok",
      value: true,
    })
    expect(evaluatePlanExpr(legacy([{ field: "round", op: ">=", value: "$self.active.energy" }]), ctx)).toMatchObject({
      status: "ok",
      value: true,
    })
  })

  it("字段不可读 ⇒ field-unavailable（不被旧谓词吞成 false；anyOf 成员同样预检）", () => {
    const ctx = basicContext()
    // 发射者快照缺失：self.firstMoverThisRound 求值为 undefined
    expect(evaluatePlanExpr(legacy([{ field: "self.firstMoverThisRound", op: "==", value: true }]), ctx)).toEqual({
      status: "unavailable",
      perspective: "player",
      transferable: true,
      reason: "field-unavailable",
      path: "when[0].field",
    })
    // anyOf 里有一个成员不可读：整组不可读（不是 false，也不能被另一个成员的真值掩盖）
    const anyOf = evaluatePlanExpr(
      legacy([{ anyOf: [{ field: "self.firstMoverThisRound", op: "==", value: true }, { field: "round", op: "==", value: 2 }] }], "any"),
      ctx,
    )
    expect(anyOf).toEqual({ status: "unavailable", perspective: "player", transferable: true, reason: "field-unavailable", path: "when[0].anyOf[0].field" })
    // $field 引用不可读
    expect(
      evaluatePlanExpr(legacy([{ field: "round", op: ">=", value: "$self.firstMoverThisRound" }]), ctx),
    ).toMatchObject({ status: "unavailable", reason: "field-unavailable", path: "when[0].value" })
  })

  it("没有字段上下文 ⇒ field-unavailable（不伪造另一套比较语义）", () => {
    const ctx = createPlanExprContext({ perspective: "player" })
    expect(evaluatePlanExpr(legacy([{ field: "round", op: ">=", value: 1 }]), ctx)).toMatchObject({
      status: "unavailable",
      reason: "field-unavailable",
    })
  })
})

// ── V2 意图 ──────────────────────────────────────────────────────────

describe("plan expression evaluation: intent / intent-is", () => {
  it("五条 intent 路径的活跃读数", () => {
    const ctx = v2Context()
    expect(evaluatePlanExpr({ kind: "intent", path: "active" }, ctx)).toMatchObject({ status: "ok", type: "boolean", value: true })
    expect(evaluatePlanExpr({ kind: "intent", path: "activeId" }, ctx)).toMatchObject({ status: "ok", type: "string", value: "burst" })
    expect(evaluatePlanExpr({ kind: "intent", path: "actionsSinceEntry" }, ctx)).toMatchObject({ status: "ok", type: "number", value: 2 })
    expect(evaluatePlanExpr({ kind: "intent", path: "scriptStepIndex" }, ctx)).toMatchObject({ status: "ok", type: "number", value: 1 })
    expect(evaluatePlanExpr({ kind: "intent", path: "scriptAborted" }, ctx)).toMatchObject({ status: "ok", type: "boolean", value: false })
  })

  it("无活跃意图：active=false 合法；其余路径 intent-inactive", () => {
    const ctx = v2Context(INACTIVE_SLOT)
    expect(evaluatePlanExpr({ kind: "intent", path: "active" }, ctx)).toMatchObject({ status: "ok", value: false })
    for (const path of ["activeId", "actionsSinceEntry", "scriptStepIndex", "scriptAborted"] as const) {
      expect(evaluatePlanExpr({ kind: "intent", path }, ctx)).toEqual({
        status: "unavailable",
        perspective: "player",
        transferable: true,
        reason: "intent-inactive",
        path: "",
      })
    }
  })

  it("活跃意图未声明 script ⇒ script-undeclared", () => {
    const slot: IntentSlotState = { currentIntentId: "poke", actionsSinceEntry: 0, scriptStepIndex: 0, scriptAborted: false }
    const ctx = v2Context(slot)
    expect(evaluatePlanExpr({ kind: "intent", path: "scriptStepIndex" }, ctx)).toMatchObject({
      status: "unavailable",
      reason: "script-undeclared",
    })
    expect(evaluatePlanExpr({ kind: "intent", path: "scriptAborted" }, ctx)).toMatchObject({
      status: "unavailable",
      reason: "script-undeclared",
    })
    // 非脚本路径不受影响
    expect(evaluatePlanExpr({ kind: "intent", path: "actionsSinceEntry" }, ctx)).toMatchObject({ status: "ok", value: 0 })
  })

  it("缺少 V2 上下文 / 快照 ⇒ intent-context-unavailable", () => {
    const noSnapshot = basicContext()
    expect(evaluatePlanExpr({ kind: "intent", path: "active" }, noSnapshot)).toEqual({
      status: "unavailable",
      perspective: "player",
      transferable: true,
      reason: "intent-context-unavailable",
      path: "",
    })
    expect(evaluatePlanExpr({ kind: "intent-is", intentId: "burst" }, noSnapshot)).toMatchObject({
      status: "unavailable",
      reason: "intent-context-unavailable",
    })
    // 空 intents 的计划造不出快照 ⇒ 同一不可读原因
    expect(snapshotOf(ACTIVE_SLOT, [])).toBeUndefined()
  })

  it("intent-is：活跃匹配 / 不匹配 / 无活跃 ⇒ false（合法读数）", () => {
    expect(evaluatePlanExpr({ kind: "intent-is", intentId: "burst" }, v2Context())).toMatchObject({ status: "ok", value: true })
    expect(evaluatePlanExpr({ kind: "intent-is", intentId: "poke" }, v2Context())).toMatchObject({ status: "ok", value: false })
    expect(evaluatePlanExpr({ kind: "intent-is", intentId: "burst" }, v2Context(INACTIVE_SLOT))).toMatchObject({
      status: "ok",
      value: false,
    })
  })

  it("绕过静态校验传空 intentId ⇒ runtime-type-mismatch（与 validate 对齐）", () => {
    expect(evaluatePlanExpr({ kind: "intent-is", intentId: "" }, v2Context())).toEqual({
      status: "unavailable",
      perspective: "player",
      transferable: true,
      reason: "runtime-type-mismatch",
      path: "intentId",
    })
  })

  it("上下文声明的层与快照层不一致 ⇒ intent-context-unavailable（不静默读另一层）", () => {
    const ctx = v2Context(ACTIVE_SLOT, { layer: "single:main", intentLayer: "general" })
    expect(evaluatePlanExpr({ kind: "intent", path: "active" }, ctx)).toMatchObject({
      status: "unavailable",
      reason: "intent-context-unavailable",
    })
    const matching = v2Context(ACTIVE_SLOT, { layer: "single:main", intentLayer: "single:main" })
    expect(evaluatePlanExpr({ kind: "intent", path: "active" }, matching)).toMatchObject({ status: "ok", value: true })
  })
})

// ── if 与惰性分支 ─────────────────────────────────────────────────────

describe("plan expression evaluation: if 只求值选中分支", () => {
  it("condition 可读时只求值选中分支（未选分支的 field-unavailable 不传播）", () => {
    const ctx = basicContext()
    const expression: PlanExprNode = {
      kind: "if",
      condition: { kind: "compare", op: ">=", left: { kind: "field", field: "round" }, right: lit(1) },
      then: lit(1),
      else: { kind: "field", field: "self.firstMoverThisRound" },
    }
    expect(evaluatePlanExpr(expression, ctx)).toMatchObject({ status: "ok", value: 1 })
  })

  it("未选分支的 zero-divisor / intent-inactive 不执行也不传播", () => {
    const ctx = v2Context(INACTIVE_SLOT)
    const guard: PlanExprNode = { kind: "if", condition: lit(true), then: lit(7), else: { kind: "divide", left: lit(1), right: lit(0) } }
    expect(evaluatePlanExpr(guard, ctx)).toMatchObject({ status: "ok", value: 7 })
    const guarded: PlanExprNode = { kind: "if", condition: lit(false), then: { kind: "intent", path: "activeId" }, else: lit(0) }
    expect(evaluatePlanExpr(guarded, ctx)).toMatchObject({ status: "ok", value: 0 })
    // 反过来：选中的分支照常传播
    const selected: PlanExprNode = { kind: "if", condition: lit(true), then: { kind: "intent", path: "activeId" }, else: lit(0) }
    expect(evaluatePlanExpr(selected, ctx)).toMatchObject({ status: "unavailable", reason: "intent-inactive" })
  })

  it("condition 不可读时传播 condition 的错误（不求值分支）", () => {
    const ctx = basicContext()
    const expression: PlanExprNode = {
      kind: "if",
      condition: { kind: "field", field: "self.firstMoverThisRound" },
      then: lit(1),
      else: lit(0),
    }
    const detailed = evaluatePlanExprDetailed(expression, ctx)
    expect(detailed.result).toEqual({ status: "unavailable", perspective: "player", transferable: true, reason: "field-unavailable", path: "condition" })
    // 分支没有执行：诊断里只有 condition 与根节点（`if` 自身）
    expect(detailed.diagnostics.map((d) => d.path)).toEqual(["condition", ""])
  })

  it("condition 运行期不是 boolean ⇒ runtime-type-mismatch", () => {
    const ctx: PlanExprContext = { perspective: "player", readField: () => 1, readMechanic: () => null }
    const expression: PlanExprNode = {
      kind: "if",
      condition: { kind: "field", field: "self.characters.1602.alive" },
      then: lit(1),
      else: lit(0),
    }
    // readField 返回 number，而静态声明是 boolean
    expect(reasonOf(evaluatePlanExpr(expression, ctx))).toBe("runtime-type-mismatch")
  })
})

// ── 逻辑组合 ─────────────────────────────────────────────────────────

describe("plan expression evaluation: not / and / or", () => {
  it("not / and / or 的基本语义", () => {
    const ctx = basicContext()
    expect(evaluatePlanExpr({ kind: "not", operand: lit(false) }, ctx)).toMatchObject({ status: "ok", value: true })
    expect(evaluatePlanExpr({ kind: "and", operands: [lit(true), lit(true)] }, ctx)).toMatchObject({ status: "ok", value: true })
    expect(evaluatePlanExpr({ kind: "and", operands: [lit(true), lit(false)] }, ctx)).toMatchObject({ status: "ok", value: false })
    expect(evaluatePlanExpr({ kind: "or", operands: [lit(false), lit(true)] }, ctx)).toMatchObject({ status: "ok", value: true })
    expect(evaluatePlanExpr({ kind: "or", operands: [lit(false), lit(false)] }, ctx)).toMatchObject({ status: "ok", value: false })
  })

  it("任一操作数不可读 ⇒ 传播最左侧不可读（即使前面的真值已能定论）", () => {
    const ctx = basicContext()
    const missing: PlanExprNode = { kind: "field", field: "self.firstMoverThisRound" }
    // and: 前一项 false 已能定论，但不可读必须传播（不用真值掩盖缺失数据）
    expect(evaluatePlanExpr({ kind: "and", operands: [lit(false), missing] }, ctx)).toEqual({
      status: "unavailable",
      perspective: "player",
      transferable: true,
      reason: "field-unavailable",
      path: "operands[1]",
    })
    // or: 前一项 true 已能定论，同样传播
    expect(evaluatePlanExpr({ kind: "or", operands: [lit(true), missing] }, ctx)).toMatchObject({
      status: "unavailable",
      path: "operands[1]",
    })
    // 多个不可读 ⇒ 最左侧那条（operands[0]）
    const left: PlanExprNode = { kind: "divide", left: lit(1), right: lit(0) }
    expect(evaluatePlanExpr({ kind: "and", operands: [left, missing] }, ctx)).toMatchObject({
      status: "unavailable",
      reason: "zero-divisor",
      path: "operands[0].right",
    })
  })

  it("空操作数在运行期同样不可读（静态校验已拒收）", () => {
    const ctx = basicContext()
    expect(reasonOf(evaluatePlanExpr({ kind: "and", operands: [] }, ctx))).toBe("runtime-type-mismatch")
    expect(reasonOf(evaluatePlanExpr({ kind: "or", operands: undefined as never }, ctx))).toBe("runtime-type-mismatch")
  })
})

// ── 比较 ─────────────────────────────────────────────────────────────

describe("plan expression evaluation: compare 严格类型", () => {
  it("六个算子", () => {
    const ctx = basicContext()
    const cmp = (op: "==" | "!=" | "<" | "<=" | ">" | ">=", left: PlanExprNode, right: PlanExprNode) =>
      evaluatePlanExpr({ kind: "compare", op, left, right }, ctx)
    expect(cmp("==", lit(2), lit(2))).toMatchObject({ status: "ok", value: true })
    expect(cmp("!=", lit(2), lit(2))).toMatchObject({ status: "ok", value: false })
    expect(cmp("<", lit(1), lit(2))).toMatchObject({ status: "ok", value: true })
    expect(cmp("<=", lit(2), lit(2))).toMatchObject({ status: "ok", value: true })
    expect(cmp(">", lit(3), lit(2))).toMatchObject({ status: "ok", value: true })
    expect(cmp(">=", lit(1), lit(2))).toMatchObject({ status: "ok", value: false })
    expect(cmp("==", lit("a"), lit("a"))).toMatchObject({ status: "ok", value: true })
    expect(cmp("!=", lit(true), lit(false))).toMatchObject({ status: "ok", value: true })
  })

  it("不做数值字符串 / 布尔数字同化（旧 compare 的同化不复制到新 AST）", () => {
    const ctx = basicContext()
    // "2" vs 2：静态校验已拒收；运行期同样按类型不符不可读
    expect(reasonOf(evaluatePlanExpr({ kind: "compare", op: "==", left: lit("2"), right: lit(2) }, ctx))).toBe("runtime-type-mismatch")
    // true vs 1：同
    expect(reasonOf(evaluatePlanExpr({ kind: "compare", op: "==", left: lit(true), right: lit(1) }, ctx))).toBe("runtime-type-mismatch")
    // 大小比较遇到字符串 ⇒ 不可读
    expect(reasonOf(evaluatePlanExpr({ kind: "compare", op: "<", left: lit("a"), right: lit("b") }, ctx))).toBe("runtime-type-mismatch")
  })

  it("最左侧不可读传播", () => {
    const ctx = basicContext()
    const missing: PlanExprNode = { kind: "field", field: "self.firstMoverThisRound" }
    expect(evaluatePlanExpr({ kind: "compare", op: "==", left: missing, right: lit(1) }, ctx)).toMatchObject({
      status: "unavailable",
      path: "left",
    })
    expect(evaluatePlanExpr({ kind: "compare", op: "==", left: lit(1), right: missing }, ctx)).toMatchObject({
      status: "unavailable",
      path: "right",
    })
  })
})

// ── 数值运算 ─────────────────────────────────────────────────────────

describe("plan expression evaluation: 数值运算", () => {
  const ctx = basicContext()
  const num = (expression: PlanExprNode) => {
    const result = evaluatePlanExpr(expression, ctx)
    return result.status === "ok" ? result.value : `unavailable:${result.reason}`
  }

  it("add / multiply / min / max", () => {
    expect(num({ kind: "add", operands: [lit(1), lit(2), lit(-3)] })).toBe(0)
    expect(num({ kind: "multiply", operands: [lit(2), lit(3)] })).toBe(6)
    expect(num({ kind: "min", operands: [lit(5), lit(3), lit(9)] })).toBe(3)
    expect(num({ kind: "max", operands: [lit(5), lit(3), lit(9)] })).toBe(9)
    expect(num({ kind: "add", operands: [lit(1)] })).toBe(1)
  })

  it("subtract / divide / mod", () => {
    expect(num({ kind: "subtract", left: lit(3), right: lit(5) })).toBe(-2)
    expect(num({ kind: "divide", left: lit(6), right: lit(4) })).toBe(1.5)
    expect(num({ kind: "mod", left: lit(7), right: lit(4) })).toBe(3)
  })

  it("零分母 ⇒ zero-divisor（除法 / 取模 / 倒数）", () => {
    expect(num({ kind: "divide", left: lit(1), right: lit(0) })).toBe("unavailable:zero-divisor")
    expect(num({ kind: "divide", left: lit(1), right: lit(-0) })).toBe("unavailable:zero-divisor")
    expect(num({ kind: "mod", left: lit(1), right: lit(0) })).toBe("unavailable:zero-divisor")
    expect(num({ kind: "reciprocal", operand: lit(0) })).toBe("unavailable:zero-divisor")
  })

  it("negate / reciprocal / abs", () => {
    expect(num({ kind: "negate", operand: lit(2) })).toBe(-2)
    expect(num({ kind: "negate", operand: lit(0) })).toBe(0)
    expect(num({ kind: "reciprocal", operand: lit(4) })).toBe(0.25)
    expect(num({ kind: "abs", operand: lit(-2) })).toBe(2)
    expect(num({ kind: "abs", operand: lit(2) })).toBe(2)
  })

  it("clamp：正常截断 / 非法区间 / 越界值", () => {
    const clamp = (value: number, min: number, max: number) =>
      num({ kind: "clamp", value: lit(value), min: lit(min), max: lit(max) })
    expect(clamp(5, 0, 3)).toBe(3)
    expect(clamp(-1, 0, 3)).toBe(0)
    expect(clamp(2, 0, 3)).toBe(2)
    expect(clamp(1, 5, 2)).toBe("unavailable:invalid-clamp-range")
    expect(clamp(1, 2, 2)).toBe(2)
  })

  it("indicator：true → 1、false → 0", () => {
    expect(num({ kind: "indicator", condition: lit(true) })).toBe(1)
    expect(num({ kind: "indicator", condition: lit(false) })).toBe(0)
    expect(num({ kind: "indicator", condition: { kind: "field", field: "self.firstMoverThisRound" } })).toBe(
      "unavailable:field-unavailable",
    )
  })

  it("任何 NaN / Infinity ⇒ non-finite-result", () => {
    expect(num({ kind: "multiply", operands: [lit(Number.MAX_VALUE), lit(2)] })).toBe("unavailable:non-finite-result")
    expect(num({ kind: "add", operands: [lit(Number.MAX_VALUE), lit(Number.MAX_VALUE)] })).toBe("unavailable:non-finite-result")
    expect(num({ kind: "subtract", left: lit(-Number.MAX_VALUE), right: lit(Number.MAX_VALUE) })).toBe(
      "unavailable:non-finite-result",
    )
    // 下溢到 0 是有限数，不算错误
    expect(num({ kind: "multiply", operands: [lit(Number.MIN_VALUE), lit(0)] })).toBe(0)
  })

  it("数值算子的不可读传播（最左侧）", () => {
    const missing: PlanExprNode = { kind: "field", field: "self.firstMoverThisRound" }
    expect(num({ kind: "add", operands: [missing, lit(1)] })).toBe("unavailable:field-unavailable")
    expect(num({ kind: "subtract", left: lit(1), right: missing })).toBe("unavailable:field-unavailable")
  })
})

// ── weighted-sum ─────────────────────────────────────────────────────

describe("plan expression evaluation: weighted-sum", () => {
  const ctx = basicContext()

  it("按 terms 顺序累加，逐项产出 {weight, value, contribution}，总分 = 各 contribution 之和", () => {
    const expression: PlanExprNode = {
      kind: "weighted-sum",
      terms: [
        { weight: 2, value: { kind: "field", field: "round" } },
        { weight: -1, value: lit(1) },
        { weight: 0.5, value: lit(4) },
      ],
    }
    const detailed = evaluatePlanExprDetailed(expression, ctx)
    expect(detailed.result).toEqual({ status: "ok", perspective: "player", transferable: true, type: "number", value: 5 })
    expect(detailed.weightedSums).toEqual([
      {
        path: "",
        terms: [
          { weight: 2, value: 2, contribution: 4 },
          { weight: -1, value: 1, contribution: -1 },
          { weight: 0.5, value: 4, contribution: 2 },
        ],
        total: 5,
      },
    ])
    const terms = detailed.weightedSums[0]?.terms ?? []
    expect(terms.reduce((sum, term) => sum + term.contribution, 0)).toBe(detailed.weightedSums[0]?.total)
  })

  it("顺序就是 terms 数组顺序（不是按权重排序）", () => {
    const expression: PlanExprNode = {
      kind: "weighted-sum",
      terms: [
        { weight: 1, value: lit(1) },
        { weight: 1, value: lit(2) },
      ],
    }
    expect(evaluatePlanExprDetailed(expression, ctx).weightedSums[0]?.terms.map((term) => term.value)).toEqual([1, 2])
  })

  it("-0：贡献与总分都归零", () => {
    const expression: PlanExprNode = {
      kind: "weighted-sum",
      terms: [{ weight: 0, value: lit(-5) }, { weight: -1, value: lit(0) }],
    }
    const detailed = evaluatePlanExprDetailed(expression, ctx)
    expect(detailed.result).toMatchObject({ status: "ok" })
    const value = (detailed.result as { value: number }).value
    expect(Object.is(value, -0)).toBe(false)
    expect(value).toBe(0)
    for (const term of detailed.weightedSums[0]?.terms ?? []) {
      expect(Object.is(term.contribution, -0)).toBe(false)
    }
    expect(Object.is(detailed.weightedSums[0]?.total, -0)).toBe(false)
  })

  it("空 terms / 项不可读 / 非有限贡献", () => {
    expect(reasonOf(evaluatePlanExpr({ kind: "weighted-sum", terms: [] }, ctx))).toBe("runtime-type-mismatch")
    const missing: PlanExprNode = { kind: "field", field: "self.firstMoverThisRound" }
    expect(
      evaluatePlanExpr({ kind: "weighted-sum", terms: [{ weight: 1, value: lit(1) }, { weight: 1, value: missing }] }, ctx),
    ).toMatchObject({ status: "unavailable", reason: "field-unavailable", path: "terms[1].value" })
    expect(
      reasonOf(evaluatePlanExpr({ kind: "weighted-sum", terms: [{ weight: Number.MAX_VALUE, value: lit(Number.MAX_VALUE) }] }, ctx)),
    ).toBe("non-finite-result")
  })

  it("不可读时不产出分解（不给半份读数）", () => {
    const missing: PlanExprNode = { kind: "field", field: "self.firstMoverThisRound" }
    const detailed = evaluatePlanExprDetailed({ kind: "weighted-sum", terms: [{ weight: 1, value: missing }] }, ctx)
    expect(detailed.result.status).toBe("unavailable")
    expect(detailed.weightedSums).toEqual([])
  })
})

// ── 视角、诊断、幂等、安全 ────────────────────────────────────────────

describe("plan expression evaluation: 视角与诊断", () => {
  it("perspective 透传到结果与每条诊断", () => {
    const result = evaluatePlanExpr(lit(1), createPlanExprContext({ perspective: "omniscient" }))
    expect(result.perspective).toBe("omniscient")
    const detailed = evaluatePlanExprDetailed(
      { kind: "and", operands: [lit(true), { kind: "field", field: "round" }] },
      createPlanExprContext({ fieldView: createOmniscientFieldView(fieldContextOf()) }),
    )
    expect(detailed.perspective).toBe("omniscient")
    expect(detailed.diagnostics.map((diagnostic) => diagnostic.perspective)).toEqual(["omniscient", "omniscient", "omniscient"])
  })

  it("玩家视角读取层拒绝 omniscient 结果", () => {
    const player = evaluatePlanExpr(lit(1), basicContext())
    expect(playerPerspectiveResultOf(player)).toEqual(player)
    const omniscient = evaluatePlanExpr(lit(1), createPlanExprContext({ perspective: "omniscient" }))
    expect(playerPerspectiveResultOf(omniscient)).toBeUndefined()
    const unavailable = evaluatePlanExpr(
      { kind: "field", field: "round" },
      createPlanExprContext({ perspective: "omniscient" }),
    )
    expect(playerPerspectiveResultOf(unavailable)).toBeUndefined()
  })

  it("诊断记录路径 / kind / 静态类型 / 值或原因（后序：子先于父）", () => {
    const detailed = evaluatePlanExprDetailed(
      { kind: "compare", op: ">=", left: { kind: "field", field: "round" }, right: lit(1) },
      basicContext(),
    )
    expect(detailed.diagnostics).toEqual([
      { path: "left", kind: "field", type: "number", perspective: "player", status: "ok", value: 2 },
      { path: "right", kind: "literal", type: "number", perspective: "player", status: "ok", value: 1 },
      { path: "", kind: "compare", type: "boolean", perspective: "player", status: "ok", value: true },
    ])
    const unavailable = evaluatePlanExprDetailed(
      { kind: "divide", left: lit(1), right: lit(0) },
      basicContext(),
    )
    expect(unavailable.diagnostics.at(-1)).toEqual({
      path: "",
      kind: "divide",
      type: "number",
      perspective: "player",
      status: "unavailable",
      reason: "zero-divisor",
    })
  })

  it("相同上下文与 AST 的重复求值结果相同", () => {
    const expression: PlanExprNode = {
      kind: "add",
      operands: [{ kind: "field", field: "round" }, { kind: "multiply", operands: [lit(2), lit(3)] }],
    }
    const ctx = basicContext()
    const first = evaluatePlanExprDetailed(expression, ctx)
    const second = evaluatePlanExprDetailed(expression, ctx)
    expect(second).toEqual(first)
  })

  it("未校验的畸形 AST 不抛异常（未知 kind / 缺键 / 成员类型错）", () => {
    const ctx = basicContext()
    const malformed: PlanExprNode[] = [
      { kind: "runJavaScript", value: 1 } as unknown as PlanExprNode,
      { kind: "literal" } as PlanExprNode,
      { kind: "and" } as PlanExprNode,
      { kind: "if", condition: lit(true) } as unknown as PlanExprNode,
      { kind: "clamp", value: lit(1) } as unknown as PlanExprNode,
      { kind: "weighted-sum", terms: [{ weight: 1 }] } as unknown as PlanExprNode,
      null as unknown as PlanExprNode,
    ]
    for (const node of malformed) {
      expect(() => evaluatePlanExpr(node, ctx)).not.toThrow()
      expect(evaluatePlanExpr(node, ctx).status).toBe("unavailable")
    }
  })
})

// ── 本轮新增：求值预算、同源预检、未知路径、weight -0、层绑定 ────────────────

describe("plan expression evaluation: 未校验深 AST 的预算防护", () => {
  /** 构造 depth 层嵌套 not（不递归构造，逐层对象字面量；纯 JS 循环） */
  function nestedNot(depth: number): PlanExprNode {
    let node: PlanExprNode = lit(true)
    for (let i = 1; i < depth; i++) node = { kind: "not", operand: node }
    return node
  }

  it("深度 17 ⇒ evaluation-limit-exceeded（不抛 RangeError）", () => {
    const ctx = basicContext()
    const expression = nestedNot(17)
    let result: PlanExprResult | undefined
    expect(() => {
      result = evaluatePlanExpr(expression, ctx)
    }).not.toThrow()
    expect(result).toMatchObject({ status: "unavailable", reason: "evaluation-limit-exceeded" })
    // 诊断也透传同一原因
    const detailed = evaluatePlanExprDetailed(expression, ctx)
    expect(detailed.diagnostics.some((diagnostic) => diagnostic.reason === "evaluation-limit-exceeded")).toBe(true)
  })

  it("极深嵌套（5000 层）同样只返回 evaluation-limit-exceeded，不栈溢出", () => {
    const ctx = basicContext()
    const expression = nestedNot(5000)
    expect(() => evaluatePlanExpr(expression, ctx)).not.toThrow()
    expect(reasonOf(evaluatePlanExpr(expression, ctx))).toBe("evaluation-limit-exceeded")
  })

  it("节点数超限（>MAX_EXPR_NODES）⇒ evaluation-limit-exceeded", () => {
    const ctx = basicContext()
    // 129 个节点：1 个 add + 128 个字面量（静态校验同样会拒收这一形状）
    const operands = Array.from({ length: MAX_EXPR_NODES }, () => lit(1))
    const expression: PlanExprNode = { kind: "add", operands }
    expect(() => evaluatePlanExpr(expression, ctx)).not.toThrow()
    expect(reasonOf(evaluatePlanExpr(expression, ctx))).toBe("evaluation-limit-exceeded")
  })

  it("预算内的深/宽 AST 正常出值（预算不误伤合法输入）", () => {
    const ctx = basicContext()
    expect(evaluatePlanExpr(nestedNot(16), ctx)).toMatchObject({ status: "ok", value: false })
    const wide: PlanExprNode = { kind: "add", operands: Array.from({ length: MAX_EXPR_NODES - 1 }, () => lit(1)) }
    expect(evaluatePlanExpr(wide, ctx)).toMatchObject({ status: "ok", value: MAX_EXPR_NODES - 1 })
  })
})

describe("plan expression evaluation: legacy-when 预检与旧谓词同源", () => {
  it("readField 与 fieldContext 不一致时，以 fieldContext（旧谓词）为准", () => {
    const fieldContext = fieldContextOf()
    // 手搓上下文：readField 故意"读不到"任何东西（或读出假值），而 fieldContext 是正常的
    const lyingContext: PlanExprContext = {
      perspective: "player",
      fieldContext,
      readField: () => undefined,
      readMechanic: () => null,
    }
    // round=2 ⇒ `round >= 2` 为真；若预检走 readField 会误判 field-unavailable
    expect(evaluatePlanExpr({ kind: "legacy-when", when: [{ field: "round", op: ">=", value: 2 }] }, lyingContext)).toMatchObject({
      status: "ok",
      value: true,
    })
    // 反向：readField 说"可读"，但 fieldContext 里该字段不可读 ⇒ 必须 field-unavailable
    const optimisticContext: PlanExprContext = {
      perspective: "player",
      fieldContext,
      readField: () => 1,
      readMechanic: () => null,
    }
    expect(
      evaluatePlanExpr({ kind: "legacy-when", when: [{ field: "self.firstMoverThisRound", op: "==", value: true }] }, optimisticContext),
    ).toMatchObject({ status: "unavailable", reason: "field-unavailable" })
    // 若预检走了 readField（恒 1），上面这条会被旧谓词静默算成 false
    expect(reasonOf(
      evaluatePlanExpr({ kind: "legacy-when", when: [{ field: "self.firstMoverThisRound", op: "==", value: true }] }, optimisticContext),
    )).not.toBe("ok")
  })
})

describe("plan expression evaluation: intent 路径先校验", () => {
  it("未知 path 在任何上下文里都是 runtime-type-mismatch（不被缺快照掩盖）", () => {
    const bare: PlanExprContext = { perspective: "player", readField: () => undefined, readMechanic: () => null }
    expect(evaluatePlanExpr({ kind: "intent", path: "bogus" as never }, bare)).toEqual({
      status: "unavailable",
      perspective: "player",
      transferable: true,
      reason: "runtime-type-mismatch",
      path: "path",
    })
    // 有快照时同样是 runtime-type-mismatch
    expect(reasonOf(evaluatePlanExpr({ kind: "intent", path: "bogus" as never }, v2Context()))).toBe("runtime-type-mismatch")
  })

  it("缺 intentLayer 的手搓上下文 ⇒ intent-context-unavailable（不得默认选层）", () => {
    const intent = snapshotOf(ACTIVE_SLOT)
    const handRolled: PlanExprContext = {
      perspective: "player",
      readField: () => undefined,
      readMechanic: () => null,
      readIntent: () => intent,
    }
    expect(evaluatePlanExpr({ kind: "intent", path: "active" }, handRolled)).toMatchObject({
      status: "unavailable",
      reason: "intent-context-unavailable",
    })
    expect(evaluatePlanExpr({ kind: "intent-is", intentId: "burst" }, handRolled)).toMatchObject({
      status: "unavailable",
      reason: "intent-context-unavailable",
    })
  })
})

describe("plan expression evaluation: weighted-sum 的 weight 归零", () => {
  it("weight = -0 在分解里归一为 0", () => {
    const detailed = evaluatePlanExprDetailed(
      { kind: "weighted-sum", terms: [{ weight: -0, value: lit(5) }, { weight: 1, value: lit(2) }] },
      basicContext(),
    )
    const sum = detailed.weightedSums[0]
    expect(sum).toBeDefined()
    expect(Object.is(sum?.terms[0]?.weight, -0)).toBe(false)
    expect(sum?.terms[0]?.weight).toBe(0)
    expect(Object.is(sum?.terms[0]?.contribution, -0)).toBe(false)
    expect(sum?.total).toBe(2)
  })
})
