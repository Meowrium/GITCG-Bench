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

/** B7-a 环境随机分岔 + 精确期望值：EV 数学、校验拒绝、执行期不猜分支、planId 契约。 */

import { describe, expect, it } from "vitest"
import {
  CHANCE_GUARDS,
  CHANCE_PROBABILITY_TOLERANCE,
  chanceCoverageIssues,
  evaluateChanceValue,
  isUnconditionalChanceBranch,
  matchChanceBranch,
  planChancePathOf,
  validateChanceNode,
  type ChanceNodeV1,
} from "./chance-node.js"
import { computePlanId, validateGamePlan } from "./validate.js"

function leaf(id: string, prior: number): ChanceNodeV1 {
  return { kind: "leaf", id, leaf: { id, source: "llmPrior", prior } }
}

/**
 * 分支规格：`when` 缺省 = 无条件（B11 里只有最后一条可以缺省，其余必须是条件分支）。
 * 条件写法只用于结构腿校验，不参与字段存在性校核（那是 validate.ts 的职责）。
 */
type BranchSpec = {
  id: string
  probability: number
  child: ChanceNodeV1
  when?: ReadonlyArray<{ field: string; op: string; value: number | boolean }>
}

/** 一个恒真的条件分支（覆盖腿只判"有无 when"，不判条件内容） */
const ALWAYS: ReadonlyArray<{ field: string; op: string; value: number }> = [{ field: "dice.total", op: ">=", value: 0 }]

function chanceNode(branches: BranchSpec[]): ChanceNodeV1 {
  return {
    kind: "chance",
    id: "chance-1",
    event: { kind: "diceRoll", model: "uniform-dice-types/1", version: 1 },
    branches: branches.map((branch) => ({
      id: branch.id,
      probability: branch.probability,
      ...(branch.when !== undefined ? { when: branch.when as never } : {}),
      continuation: branch.child,
    })),
  }
}

const evalLeaf = (value: (leafId: string) => number | undefined) => ({
  evaluateLeaf: (node: { id: string }) => value(node.id),
})

describe("EV 求值（精确枚举，不抽样）", () => {
  it("chance：EV = Σ p·EV(child)", () => {
    const node = chanceNode([
      { id: "a", probability: 0.5, child: leaf("la", 10) },
      { id: "b", probability: 0.5, child: leaf("lb", 0) },
    ])
    const reading = evaluateChanceValue(node, evalLeaf((id) => (id === "la" ? 10 : 0)))
    expect(reading.ev).toBe(5)
    expect(reading.children.map((child) => [child.id, child.ev, child.probability]))
      .toEqual([["a", 10, 0.5], ["b", 0, 0.5]])
    expect(reading.unresolved).toEqual([])
  })

  it("非均匀概率：EV = 0.25·4 + 0.75·(-4) = -2", () => {
    const node = chanceNode([
      { id: "win", probability: 0.25, child: leaf("w", 4) },
      { id: "lose", probability: 0.75, child: leaf("l", -4) },
    ])
    expect(evaluateChanceValue(node, evalLeaf((id) => (id === "w" ? 4 : -4))).ev).toBe(-2)
  })

  it("decision：取 EV 最大者；并列按 tieOrder 裁决（确定性）", () => {
    const node: ChanceNodeV1 = {
      kind: "decision",
      id: "d1",
      candidates: [
        { id: "A", continuation: leaf("la", 1) },
        { id: "B", continuation: leaf("lb", 1) },
      ],
      tieOrder: ["B", "A"],
    }
    const reading = evaluateChanceValue(node, evalLeaf(() => 1))
    expect(reading.ev).toBe(1)
    expect(reading.chosenCandidate).toBe("B")
    expect(reading.children.find((child) => child.id === "B")?.chosen).toBe(true)
  })

  it("不可求值的叶子 ⇒ 整个节点 EV = null（不按 0 补齐），且 unresolved 说明原因", () => {
    const node = chanceNode([
      { id: "a", probability: 0.5, child: leaf("la", 10) },
      { id: "b", probability: 0.5, child: leaf("lb", 0) },
    ])
    const reading = evaluateChanceValue(node, evalLeaf((id) => (id === "la" ? 10 : undefined)))
    expect(reading.ev).toBeNull()
    expect(reading.unresolved.join("\n")).toContain("lb 不可求值")
  })

  it("decision 中任一候选不可求值 ⇒ 整体不可用（不挑可求值者）", () => {
    const node: ChanceNodeV1 = {
      kind: "decision",
      id: "d2",
      candidates: [
        { id: "A", continuation: leaf("la", 5) },
        { id: "B", continuation: leaf("lb", 0) },
      ],
    }
    const reading = evaluateChanceValue(node, evalLeaf((id) => (id === "la" ? 5 : undefined)))
    expect(reading.ev).toBeNull()
    expect(reading.children.map((child) => child.ev)).toEqual([5, null])
  })

  it("分支条件为假 ⇒ 不进入该分支的期望；缺条件求值器 ⇒ 整节点不可求值（不猜）", () => {
    const node: ChanceNodeV1 = {
      kind: "chance",
      id: "c2",
      event: { kind: "diceRoll", model: "uniform-dice-types/1", version: 1 },
      branches: [
        { id: "ours", probability: 0.5, when: [{ field: "self.side", op: "==", value: 0 }], continuation: leaf("lo", 10) },
        { id: "theirs", probability: 0.5, when: [{ field: "self.side", op: "==", value: 1 }], continuation: leaf("lt", 0) },
      ],
    }
    const withEvaluator = evaluateChanceValue(node, {
      ...evalLeaf((id) => (id === "lo" ? 10 : 0)),
      evaluateBranchWhen: (when) => (when[0] as { value: number }).value === 0,
    })
    expect(withEvaluator.ev).toBe(5)
    expect(withEvaluator.children.map((child) => child.ev)).toEqual([10, null])

    const withoutEvaluator = evaluateChanceValue(node, evalLeaf(() => 10))
    expect(withoutEvaluator.ev).toBeNull()
    expect(withoutEvaluator.unresolved.join("\n")).toContain("条件不可求值")
  })
})

describe("校验：概率完备性 / 事件闭集 / 牌表未知 / 叶子来源 / 无环", () => {
  it("合法节点（条件分支 + 末尾无条件兜底）⇒ ok", () => {
    const node = chanceNode([
      { id: "a", probability: 0.5, when: ALWAYS, child: leaf("la", 1) },
      { id: "b", probability: 0.5, child: leaf("lb", 0) },
    ])
    expect(validateChanceNode(node)).toEqual({ ok: true, issues: [] })
  })

  it("概率总和不为 1（含容差边界）⇒ 拒绝", () => {
    const bad = chanceNode([
      { id: "a", probability: 0.5, child: leaf("la", 1) },
      { id: "b", probability: 0.4, child: leaf("lb", 0) },
    ])
    const result = validateChanceNode(bad)
    expect(result.ok).toBe(false)
    expect(result.issues.map((issue) => issue.message).join("\n")).toContain("概率总和必须为 1")

    const withinTolerance = chanceNode([
      { id: "a", probability: 0.5 + CHANCE_PROBABILITY_TOLERANCE / 2, when: ALWAYS, child: leaf("la", 1) },
      { id: "b", probability: 0.5, child: leaf("lb", 0) },
    ])
    expect(validateChanceNode(withinTolerance).ok).toBe(true)
  })

  it("概率 ≤ 0 或 > 1 ⇒ 拒绝；空分支 ⇒ 拒绝", () => {
    expect(validateChanceNode(chanceNode([
      { id: "a", probability: 0, child: leaf("la", 1) },
      { id: "b", probability: 1, child: leaf("lb", 0) },
    ])).ok).toBe(false)
    expect(validateChanceNode({
      kind: "chance", id: "c", event: { kind: "diceRoll", model: "m", version: 1 }, branches: [],
    }).ok).toBe(false)
  })

  it("事件种类不在首版闭集 / 版本非正整数 ⇒ 拒绝", () => {
    const node = {
      kind: "chance" as const,
      id: "c",
      event: { kind: "weather" as never, model: "m", version: 0 },
      branches: [{ id: "a", probability: 1, continuation: leaf("la", 1) }],
    }
    const messages = validateChanceNode(node).issues.map((issue) => issue.message).join("\n")
    expect(messages).toContain("不在首版闭集")
    expect(messages).toContain("版本需为正整数")
  })

  it("draw 事件：牌表未知 ⇒ 拒绝；deckKnown: true ⇒ 通过（未知牌表不得默认均匀）", () => {
    const node: ChanceNodeV1 = {
      kind: "chance",
      id: "c-draw",
      event: { kind: "draw", model: "hypergeometric-draw/1", version: 1 },
      branches: [
        { id: "hit", probability: 0.3, when: ALWAYS as never, continuation: leaf("lh", 1) },
        { id: "miss", probability: 0.7, continuation: leaf("lm", 0) },
      ],
    }
    expect(validateChanceNode(node).ok).toBe(false)
    expect(validateChanceNode(node, { deckKnown: true }).ok).toBe(true)
  })

  it("draw 的结果参数（targetDefId / drawCount）：正整数、只属于 draw", () => {
    const withParams = (event: Record<string, unknown>): ChanceNodeV1 => ({
      kind: "chance",
      id: "c-draw",
      event: event as never,
      branches: [{ id: "only", probability: 1, continuation: leaf("l", 1) }],
    })
    // 合法声明 ⇒ 通过
    expect(validateChanceNode(withParams({ kind: "draw", model: "hypergeometric-draw/1", version: 1, targetDefId: 332004, drawCount: 2 }), { deckKnown: true }).ok).toBe(true)
    // 非正整数 ⇒ 拒绝
    for (const bad of [0, -1, 1.5]) {
      const messages = validateChanceNode(
        withParams({ kind: "draw", model: "hypergeometric-draw/1", version: 1, targetDefId: bad, drawCount: 2 }),
        { deckKnown: true },
      ).issues.map((issue) => issue.message).join("\n")
      expect(messages).toContain("targetDefId 需为正整数")
    }
    // 非 draw 事件带这两个键 ⇒ 拒绝（写了但不生效的静默面）
    const nonDraw = validateChanceNode(
      withParams({ kind: "diceRoll", model: "uniform-dice-types/1", version: 1, drawCount: 2 }),
    ).issues.map((issue) => issue.message).join("\n")
    expect(nonDraw).toContain("只对 draw 事件有意义")
  })

  it("roundFirstMover 分支数 > 2 ⇒ 拒绝", () => {
    const node: ChanceNodeV1 = {
      kind: "chance",
      id: "c-seat",
      event: { kind: "roundFirstMover", model: "engine-seat-fact/1", version: 1 },
      branches: [
        { id: "a", probability: 0.34, continuation: leaf("la", 1) },
        { id: "b", probability: 0.33, continuation: leaf("lb", 0) },
        { id: "c", probability: 0.33, continuation: leaf("lc", 0) },
      ],
    }
    expect(validateChanceNode(node).issues.map((issue) => issue.message).join("\n")).toContain("分支数不得 > 2")
  })

  it("叶子来源：非法来源 / llmPrior 非有限数 / terminal 缺记分变换 ⇒ 拒绝", () => {
    const mk = (leafNode: ChanceNodeV1): ChanceNodeV1 => ({
      kind: "chance", id: "c", event: { kind: "diceRoll", model: "m", version: 1 },
      branches: [{ id: "a", probability: 1, continuation: leafNode }],
    })
    expect(validateChanceNode(mk({ kind: "leaf", id: "x", leaf: { id: "x", source: "ismctsValue" as never } })).ok).toBe(false)
    expect(validateChanceNode(mk({ kind: "leaf", id: "x", leaf: { id: "x", source: "llmPrior", prior: Number.POSITIVE_INFINITY } })).ok).toBe(false)
    expect(validateChanceNode(mk({ kind: "leaf", id: "x", leaf: { id: "x", source: "terminal" } })).ok).toBe(false)
    expect(validateChanceNode(mk({
      kind: "leaf", id: "x",
      leaf: { id: "x", source: "terminal", terminalScoring: { win: 1, loss: -1, draw: 0 } },
    })).ok).toBe(true)
  })

  it("continuation 成环 ⇒ 拒绝（有限且无环）", () => {
    const looping: ChanceNodeV1 = {
      kind: "chance",
      id: "loop",
      event: { kind: "diceRoll", model: "m", version: 1 },
      branches: [{ id: "a", probability: 1, continuation: undefined as never }],
    }
    ;(looping as unknown as { branches: Array<{ continuation: unknown }> }).branches[0]!.continuation = looping
    expect(validateChanceNode(looping).issues.map((issue) => issue.message).join("\n")).toContain("出现环")
  })
})

describe("B11 分支覆盖契约（缺兜底 / 兜底带 when / 兜底不在末尾 / 多个兜底 / 兜底不可达）", () => {
  const issuesOf = (node: ChanceNodeV1): string[] =>
    validateChanceNode(node).issues.map((issue) => issue.path + ": " + issue.message)

  it("缺兜底：全是条件分支 ⇒ 拒绝（概率和恰好 = 1 也不能代替条件覆盖）", () => {
    // 旧口径会放行：概率总和 = 1 且 id 唯一。B11 起覆盖腿自己拒。
    const node = chanceNode([
      { id: "a", probability: 0.5, when: ALWAYS, child: leaf("la", 1) },
      { id: "b", probability: 0.5, when: ALWAYS, child: leaf("lb", 0) },
    ])
    const result = validateChanceNode(node)
    expect(result.ok).toBe(false)
    const issues = issuesOf(node)
    expect(issues.some((line) => line.startsWith("$.branches: ") && line.includes("缺少无条件兜底分支"))).toBe(true)
    // 最后一条同时带 when ⇒ 另一条独立的覆盖 issue（不是同一句的复述）
    expect(issues).toContain("$.branches[1]: 最后一条分支带 when：兜底分支不得带条件（条件分支必须全部位于兜底之前）")
    // 概率腿本身是通过的：覆盖不是概率的替代品，也不是概率的推论
    expect(issues.some((line) => line.includes("概率总和必须为 1"))).toBe(false)
  })

  it("兜底带 when + 兜底不在末尾：无条件分支在前、条件分支在后 ⇒ 两处都点名", () => {
    const node = chanceNode([
      { id: "fallback", probability: 0.5, child: leaf("lf", 1) },
      { id: "cond", probability: 0.5, when: ALWAYS, child: leaf("lc", 0) },
    ])
    const issues = issuesOf(node)
    expect(issues).toContain("$.branches[1]: 最后一条分支带 when：兜底分支不得带条件（条件分支必须全部位于兜底之前）")
    expect(issues.some((line) => line.startsWith("$.branches[0]: 无条件分支必须是最后一条分支"))).toBe(true)
  })

  it("多个无条件兜底 ⇒ 拒绝，并点名被遮蔽的兜底不可达", () => {
    const node = chanceNode([
      { id: "a", probability: 0.5, child: leaf("la", 1) },
      { id: "b", probability: 0.5, child: leaf("lb", 0) },
    ])
    const issues = issuesOf(node)
    expect(issues.some((line) => line.startsWith("$.branches: ") && line.includes("无条件分支必须唯一"))).toBe(true)
    expect(issues.some((line) => line.startsWith("$.branches[1]: ") && line.includes("兜底分支不可达"))).toBe(true)
  })

  it("合法兜底：条件分支 + 末尾唯一无条件分支 ⇒ 通过", () => {
    expect(validateChanceNode(chanceNode([
      { id: "hit", probability: 0.5, when: ALWAYS, child: leaf("lh", 1) },
      { id: "miss", probability: 0.5, child: leaf("lm", 0) },
    ]))).toEqual({ ok: true, issues: [] })
  })

  it("条件分支 + 兜底：多条条件分支同样合法（全部在兜底之前）", () => {
    expect(validateChanceNode(chanceNode([
      { id: "a", probability: 0.25, when: ALWAYS, child: leaf("la", 1) },
      { id: "b", probability: 0.25, when: ALWAYS, child: leaf("lb", 1) },
      { id: "fallback", probability: 0.5, child: leaf("lf", 0) },
    ]))).toEqual({ ok: true, issues: [] })
  })

  it("单分支 chance（概率 1、无条件）仍是合法形状：它自己就是兜底", () => {
    expect(validateChanceNode(chanceNode([{ id: "only", probability: 1, child: leaf("lo", 1) }])))
      .toEqual({ ok: true, issues: [] })
    expect(isUnconditionalChanceBranch({ when: [] })).toBe(true)
    expect(isUnconditionalChanceBranch({ when: [ALWAYS[0]] })).toBe(false)
  })

  it("嵌套节点：兜底之后的 chance 节点同样受约束，路径逐层给出", () => {
    const nested: ChanceNodeV1 = {
      kind: "chance",
      id: "outer",
      event: { kind: "diceRoll", model: "uniform-dice-types/1", version: 1 },
      branches: [
        { id: "cond", probability: 0.5, when: ALWAYS as never, continuation: leaf("lc", 1) },
        {
          id: "fallback",
          probability: 0.5,
          continuation: {
            kind: "chance",
            id: "inner",
            event: { kind: "roundFirstMover", model: "engine-seat-fact/1", version: 1 },
            branches: [{ id: "only-cond", probability: 1, when: ALWAYS as never, continuation: leaf("li", 0) }],
          },
        },
      ],
    }
    const issues = validateChanceNode(nested).issues.map((issue) => issue.path)
    expect(issues).toContain("$.branches[1].continuation.branches")
    expect(issues.some((path) => path.startsWith("$.branches[1].continuation.branches[0]"))).toBe(true)
    // 内层补上兜底 ⇒ 整棵树通过（外层本来就合法）
    const fixed: ChanceNodeV1 = {
      ...(nested as Extract<ChanceNodeV1, { kind: "chance" }>),
      branches: [
        { id: "cond", probability: 0.5, when: ALWAYS as never, continuation: leaf("lc", 1) },
        {
          id: "fallback",
          probability: 0.5,
          continuation: {
            kind: "chance",
            id: "inner",
            event: { kind: "roundFirstMover", model: "engine-seat-fact/1", version: 1 },
            branches: [
              { id: "only-cond", probability: 0.5, when: ALWAYS as never, continuation: leaf("li", 0) },
              { id: "inner-fallback", probability: 0.5, continuation: leaf("lb", 0) },
            ],
          },
        },
      ],
    }
    expect(validateChanceNode(fixed)).toEqual({ ok: true, issues: [] })
  })

  it("decision 里的条件分支不是 chance 节点，不受覆盖契约约束", () => {
    const node: ChanceNodeV1 = {
      kind: "decision",
      id: "d",
      candidates: [
        { id: "A", continuation: chanceNode([{ id: "only", probability: 1, child: leaf("la", 1) }]) },
      ],
    }
    expect(validateChanceNode(node)).toEqual({ ok: true, issues: [] })
  })
})

describe("chanceCoverageIssues（批次边界的只读覆盖腿）", () => {
  it("只报覆盖问题：概率不合法但覆盖合法的节点在这里是空数组", () => {
    const badProbability = chanceNode([
      { id: "a", probability: 0.4, when: ALWAYS, child: leaf("la", 1) },
      { id: "fallback", probability: 0.4, child: leaf("lf", 1) },
    ])
    expect(validateChanceNode(badProbability).ok).toBe(false)
    expect(chanceCoverageIssues(badProbability)).toEqual([])
  })

  it("缺兜底的嵌套路径与 validateChanceNode 逐字一致（同一实现）", () => {
    const missing = chanceNode([
      { id: "a", probability: 0.5, when: ALWAYS, child: leaf("la", 1) },
      { id: "b", probability: 0.5, when: ALWAYS, child: leaf("lb", 0) },
    ])
    const fromTree = chanceCoverageIssues(missing)
    const fromInline = validateChanceNode(missing).issues.filter((issue) => issue.path === "$.branches"
      || issue.path === "$.branches[1]")
    expect(fromTree).toEqual(fromInline)
    expect(fromTree.map((issue) => planChancePathOf(issue.path))).toEqual(["chance.branches", "chance.branches[1]"])
  })

  it("never-throw：null / 标量 / 数组 / 空对象 / 无 branches 一律跳过", () => {
    for (const junk of [null, undefined, 42, "x", [], {}, { kind: "chance" }, { kind: "decision" }]) {
      expect(() => chanceCoverageIssues(junk)).not.toThrow()
      expect(chanceCoverageIssues(junk)).toEqual([])
    }
    // 成员是 null 的畸形 branches：不抛异常（完整结构问题由 validateChanceNode 报）
    expect(() => chanceCoverageIssues({ kind: "chance", branches: [null, { id: "x" }] })).not.toThrow()
  })
})

describe("执行期：不猜分支", () => {
  const node: Extract<ChanceNodeV1, { kind: "chance" }> = {
    kind: "chance",
    id: "c-match",
    event: { kind: "diceRoll", model: "m", version: 1 },
    branches: [
      { id: "cryo", probability: 0.5, when: [{ field: "dice.cryo", op: ">=", value: 1 }], continuation: leaf("lc", 1) },
      { id: "pyro", probability: 0.5, when: [{ field: "dice.pyro", op: ">=", value: 1 }], continuation: leaf("lp", 0) },
    ],
  }

  it("命中 ⇒ 返回该分支；无命中 ⇒ null（不任取），缺求值器 ⇒ null + evaluatorMissing", () => {
    expect(matchChanceBranch(node, () => true).branch?.id).toBe("cryo")
    expect(matchChanceBranch(node, () => false).branch).toBeNull()
    expect(matchChanceBranch(node, () => false).evaluatorMissing).toBe(false)
    const missing = matchChanceBranch(node, undefined)
    expect(missing.branch).toBeNull()
    expect(missing.evaluatorMissing).toBe(true)
  })

  it("无 when 的分支恒命中（单分支 chance 的常规形态）", () => {
    const single: Extract<ChanceNodeV1, { kind: "chance" }> = {
      kind: "chance", id: "c1", event: { kind: "roundFirstMover", model: "engine-seat-fact/1", version: 1 },
      branches: [{ id: "only", probability: 1, continuation: leaf("l1", 0) }],
    }
    expect(matchChanceBranch(single, undefined).branch?.id).toBe("only")
  })
})

describe("planId 契约（内容进哈希、运行条件不进）", () => {
  const basePlan = {
    version: "GamePlanV1" as const,
    planId: "aaaaaaaaaaaa",
    parentPlanId: null,
    createdAt: "2026-09-01T00:00:00.000Z",
    author: "test",
    context: { deckCode: "code", opponent: { kind: "mirror" } },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules: [{ priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "t" }],
    fallback: { policy: "conservative" },
  }
  const withChance = {
    ...basePlan,
    chance: chanceNode([
      { id: "a", probability: 0.5, child: leaf("la", 10) },
      { id: "b", probability: 0.5, child: leaf("lb", 0) },
    ]),
  }

  it("加 chance 段 ⇒ planId 变化；改概率 ⇒ 再变（环境事件属于行为内容）", () => {
    const plain = computePlanId(basePlan as never)
    const withChanceId = computePlanId(withChance as never)
    expect(withChanceId).not.toBe(plain)

    const mutated = {
      ...withChance,
      chance: chanceNode([
        { id: "a", probability: 0.25, child: leaf("la", 10) },
        { id: "b", probability: 0.75, child: leaf("lb", 0) },
      ]),
    }
    expect(computePlanId(mutated as never)).not.toBe(withChanceId)
  })

  it("planId / createdAt / sampling / 谱系不在哈希内（改它们 planId 不变）", () => {
    const sameContent = {
      ...withChance,
      planId: "bbbbbbbbbbbb",
      createdAt: "2027-01-01T00:00:00.000Z",
      parentPlanId: "cccccccccccc",
      sampling: { seed: 42, temperature: 0.7 },
    }
    expect(computePlanId(sameContent as never)).toBe(computePlanId(withChance as never))
  })
})


describe("计划边界：validateGamePlan 接 chance-node（单一来源）", () => {
  const basePlan = {
    version: "GamePlanV1" as const,
    planId: "aaaaaaaaaaaa",
    parentPlanId: null,
    createdAt: "2026-09-01T00:00:00.000Z",
    author: "test",
    context: { deckCode: "code", opponent: { kind: "mirror" } },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules: [{ priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "t" }],
    fallback: { policy: "conservative" },
  }
  const ctx = { deck: { characters: [1703], cards: [] } }

  it("合法 chance 段 ⇒ 不产生 chance 相关 issue", () => {
    const plan = {
      ...basePlan,
      chance: chanceNode([
        { id: "a", probability: 0.5, when: ALWAYS, child: leaf("la", 1) },
        { id: "b", probability: 0.5, child: leaf("lb", 0) },
      ]),
    }
    const result = validateGamePlan(plan as never, ctx as never)
    expect(result.issues.filter((issue: { path: string }) => issue.path.startsWith("chance"))).toEqual([])
  })

  it("B11 覆盖腿经 validateGamePlan 透出计划级路径（chance.branches[...]，不静默通过）", () => {
    const plan = {
      ...basePlan,
      chance: chanceNode([
        { id: "a", probability: 0.5, when: ALWAYS, child: leaf("la", 1) },
        { id: "b", probability: 0.5, when: ALWAYS, child: leaf("lb", 0) },
      ]),
    }
    const result = validateGamePlan(plan as never, ctx as never)
    const chanceIssues = result.issues.filter((issue: { path: string }) => issue.path.startsWith("chance"))
    expect(result.ok).toBe(false)
    expect(chanceIssues.map((issue: { path: string }) => issue.path)).toContain("chance.branches")
    expect(chanceIssues.map((issue: { path: string }) => issue.path)).toContain("chance.branches[1]")
    expect(chanceIssues.map((issue: { message: string }) => issue.message).join("\n"))
      .toContain("缺少无条件兜底分支")
  })

  it("概率总和不完备 ⇒ 计划级 issue 指向 chance 路径（不静默通过）", () => {
    const plan = {
      ...basePlan,
      chance: chanceNode([
        { id: "a", probability: 0.5, when: ALWAYS, child: leaf("la", 1) },
        { id: "b", probability: 0.4, child: leaf("lb", 0) },
      ]),
    }
    const result = validateGamePlan(plan as never, ctx as never)
    const chanceIssues = result.issues.filter((issue: { path: string }) => issue.path.startsWith("chance"))
    expect(chanceIssues.length).toBeGreaterThan(0)
    expect(chanceIssues.map((issue: { message: string }) => issue.message).join("\n")).toContain("概率总和必须为 1")
  })

  it("无 chance 段 ⇒ V1 路径不新增任何 issue（旧计划逐字节不变）", () => {
    const result = validateGamePlan(basePlan as never, ctx as never)
    expect(result.issues.filter((issue: { path: string }) => issue.path.startsWith("chance"))).toEqual([])
  })

  it("draw 事件：装载期默认按结构通过（可用性由执行层强制）；chanceDeckKnown:false ⇒ 装载期拒绝", () => {
    const plan = {
      ...basePlan,
      chance: {
        kind: "chance",
        id: "c-draw",
        event: { kind: "draw", model: "hypergeometric-draw/1", version: 1 },
        branches: [
          { id: "hit", probability: 0.3, when: ALWAYS as never, continuation: leaf("lh", 1) },
          { id: "miss", probability: 0.7, continuation: leaf("lm", 0) },
        ],
      },
    }
    // 装载期只做结构校验：draw 的可用性依赖运行期牌表剩余副本数，装载时不可知 ⇒ 默认通过
    const structural = validateGamePlan(plan as never, ctx as never)
    expect(structural.issues.filter((issue: { path: string }) => issue.path.startsWith("chance"))).toEqual([])
    // 离线静态审计要按"牌表不可见"判 ⇒ 显式 chanceDeckKnown:false 才在装载期拒收
    const rejected = validateGamePlan(plan as never, ctx as never, { chanceDeckKnown: false })
    expect(rejected.issues.some((issue: { path: string }) => issue.path.startsWith("chance"))).toBe(true)
  })
})

describe("护栏", () => {
  it("点名：精确枚举 / 不抽样 / 未知牌表 / 叶子闭集 / EV=null 语义 / D3 硬边界 / seed 不进 planId", () => {
    const guards = CHANCE_GUARDS.join("\n")
    for (const needle of ["精确枚举", "蒙特卡洛", "未知牌表", "llmPrior", "EV = null", "D3", "raw seed"]) {
      expect(guards).toContain(needle)
    }
  })
})
