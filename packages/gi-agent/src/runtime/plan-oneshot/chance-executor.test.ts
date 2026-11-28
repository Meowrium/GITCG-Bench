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

/** B7-a 执行层：选点/拒收/回退 + trace 字段完备性 + 实际分支解析 + 深度预算。 */

import { describe, expect, it } from "vitest"
import type { ChanceNodeV1 } from "./chance-node.js"
import {
  CHANCE_EXECUTION_GUARDS,
  CHANCE_MAX_DEPTH,
  executeChance,
  resolveActualChanceBranch,
} from "./chance-executor.js"

function leafPriors(a: number, b: number): ChanceNodeV1 {
  return {
    kind: "chance",
    id: "root-chance",
    event: { kind: "diceRoll", model: "uniform-dice-types/1", version: 1 },
    // B11 覆盖契约：条件分支在前、末尾唯一无条件兜底（本文件多数用例不跑 validateChanceNode，
    // 但夹具仍按契约书写——否则夹具本身就在示范非法形状）
    branches: [
      { id: "hit", probability: 0.5, when: [{ field: "dice.total", op: ">=", value: 0 }], continuation: { kind: "leaf", id: "la", leaf: { id: "la", source: "llmPrior", prior: a } } },
      { id: "miss", probability: 0.5, continuation: { kind: "leaf", id: "lb", leaf: { id: "lb", source: "llmPrior", prior: b } } },
    ],
  }
}

const alwaysTrue = (): boolean => true

describe("applied：精确模型 + EV 可求值才改变选点", () => {
  it("chance 根 + llmPrior 叶子 ⇒ applied、EV = 0.5·10 + 0.5·0 = 5", () => {
    const reading = executeChance({
      node: leafPriors(10, 0),
      evaluateWhen: alwaysTrue,
      modelInput: { diceCount: 1 },
    })
    expect(reading.status).toBe("applied")
    expect(reading.reason).toBeNull()
    expect(reading.ev).toBeCloseTo(5, 12)
    expect(reading.trace.fallbackReason).toBeNull()
  })

  it("trace 字段完备：节点/模型版本/枚举数/预算/分支概率/候选 EV/并列/实际分支/回退原因", () => {
    const reading = executeChance({ node: leafPriors(10, 0), evaluateWhen: alwaysTrue, modelInput: { diceCount: 1 } })
    const trace = reading.trace
    expect(trace.nodeId).toBe("root-chance")
    expect(trace.eventKind).toBe("diceRoll")
    expect(trace.model).toBe("uniform-dice-types/1")
    expect(trace.modelVersion).toBe(1)
    expect(trace.outcomeCount).toBe(8)
    expect(trace.maxOutcomes).toBeGreaterThan(0)
    expect(trace.branchIds).toEqual(["hit", "miss"])
    expect(trace.branchProbabilities).toEqual([0.5, 0.5])
    expect(trace.candidateEvs.map((entry) => entry.id)).toEqual(["hit", "miss"])
    expect(trace.actualBranchId).toBeNull()
    expect(trace.finalRuleKey).toBeNull()
  })

  it("decision 层：取 EV 最高候选；并列按 tieOrder", () => {
    const node: ChanceNodeV1 = {
      kind: "decision",
      id: "d-root",
      candidates: [
        { id: "A", continuation: leafPriors(4, 4) },
        { id: "B", continuation: leafPriors(4, 4) },
      ],
      tieOrder: ["B", "A"],
    }
    const reading = executeChance({ node, evaluateWhen: alwaysTrue, modelInput: { diceCount: 1 } })
    expect(reading.status).toBe("applied")
    expect(reading.chosenCandidate).toBe("B")
    expect(reading.trace.candidateEvs.map((entry) => entry.id)).toEqual(["A", "B"])
  })
})

describe("unavailable：一律不改变选点（不抽样、不补 0）", () => {
  const expectUnavailable = (reading: ReturnType<typeof executeChance>, reason: string): void => {
    expect(reading.status).toBe("unavailable")
    expect(reading.reason).toBe(reason)
    expect(reading.chosenCandidate).toBeNull()
    expect(reading.ev).toBeNull()
    expect(reading.trace.fallbackReason).toBe(reason)
  }

  it("模型未注册 ⇒ unknown-model", () => {
    const node: ChanceNodeV1 = {
      kind: "chance",
      id: "c",
      event: { kind: "diceRoll", model: "made-up/9", version: 9 },
      branches: [{ id: "only", probability: 1, continuation: { kind: "leaf", id: "l", leaf: { id: "l", source: "llmPrior", prior: 1 } } }],
    }
    expectUnavailable(executeChance({ node, evaluateWhen: alwaysTrue, modelInput: { diceCount: 1 } }), "unknown-model")
  })

  it("超枚举预算 ⇒ budget-exceeded", () => {
    expectUnavailable(
      executeChance({ node: leafPriors(1, 1), evaluateWhen: alwaysTrue, modelInput: { diceCount: 12 } }),
      "budget-exceeded",
    )
  })

  it("模型输入不可用 ⇒ unavailable-input（缺牌表 / 缺座位事实）", () => {
    const drawNode: ChanceNodeV1 = {
      kind: "chance",
      id: "c-draw",
      event: { kind: "draw", model: "hypergeometric-draw/1", version: 1 },
      branches: [
        { id: "hit", probability: 0.3, continuation: { kind: "leaf", id: "l1", leaf: { id: "l1", source: "llmPrior", prior: 1 } } },
        { id: "miss", probability: 0.7, continuation: { kind: "leaf", id: "l2", leaf: { id: "l2", source: "llmPrior", prior: 0 } } },
      ],
    }
    expectUnavailable(executeChance({ node: drawNode, evaluateWhen: alwaysTrue, modelInput: {} }), "unavailable-input")

    const seatNode: ChanceNodeV1 = {
      kind: "chance",
      id: "c-seat",
      event: { kind: "roundFirstMover", model: "engine-seat-fact/1", version: 1 },
      branches: [{ id: "only", probability: 1, continuation: { kind: "leaf", id: "l", leaf: { id: "l", source: "llmPrior", prior: 1 } } }],
    }
    expectUnavailable(executeChance({ node: seatNode, evaluateWhen: alwaysTrue, modelInput: {} }), "unavailable-input")
  })

  it("叶子不可求值（engineFact 无解析器）⇒ ev-unresolved（不按 0 补齐）", () => {
    const node: ChanceNodeV1 = {
      kind: "chance",
      id: "c-fact",
      event: { kind: "diceRoll", model: "uniform-dice-types/1", version: 1 },
      branches: [{ id: "only", probability: 1, continuation: { kind: "leaf", id: "l", leaf: { id: "l", source: "engineFact", factName: "self.hp" } } }],
    }
    const reading = executeChance({ node, evaluateWhen: alwaysTrue, modelInput: { diceCount: 1 } })
    expectUnavailable(reading, "ev-unresolved")
    expect(reading.trace.candidateEvs).toEqual([{ id: "only", ev: null }])
  })

  it("节点级 when 不适用 ⇒ node-not-applicable", () => {
    const node: ChanceNodeV1 = {
      ...leafPriors(1, 0),
      when: [{ field: "self.side", op: "==", value: 1 }],
    } as ChanceNodeV1
    expectUnavailable(
      executeChance({ node, evaluateWhen: alwaysTrue, isApplicable: () => false, modelInput: { diceCount: 1 } }),
      "node-not-applicable",
    )
  })

  it("递归深度超预算 ⇒ depth-exceeded（不截断求值）", () => {
    let node: ChanceNodeV1 = { kind: "leaf", id: "leaf-end", leaf: { id: "leaf-end", source: "llmPrior", prior: 1 } }
    for (let depth = 0; depth < CHANCE_MAX_DEPTH + 2; depth += 1) {
      node = {
        kind: "decision",
        id: "d-" + String(depth),
        candidates: [{ id: "only", continuation: node }],
      }
    }
    expectUnavailable(executeChance({ node, evaluateWhen: alwaysTrue, modelInput: { diceCount: 1 } }), "depth-exceeded")
  })
})

describe("B11 零覆盖：不按 EV = 0 接管选点", () => {
  /** 只有条件分支、没有兜底的 chance 节点（旧形状：条件全假时 EV = 0 且 applied） */
  const conditionalOnly = (prior: number): ChanceNodeV1 => ({
    kind: "chance",
    id: "c-cond-only",
    event: { kind: "diceRoll", model: "uniform-dice-types/1", version: 1 },
    branches: [{
      id: "world-a",
      probability: 1,
      when: [{ field: "round", op: "==", value: 1 }],
      continuation: { kind: "leaf", id: "l", leaf: { id: "l", source: "llmPrior", prior } },
    }],
  })

  it("条件全假（零覆盖）⇒ no-branch-coverage 拒收，且 trace 点名未覆盖节点", () => {
    const reading = executeChance({
      node: conditionalOnly(3),
      evaluateWhen: () => false,
      modelInput: { diceCount: 1 },
    })
    expect(reading.status).toBe("unavailable")
    expect(reading.reason).toBe("no-branch-coverage")
    expect(reading.chosenCandidate).toBeNull()
    expect(reading.ev).toBeNull()
    expect(reading.trace.fallbackReason).toBe("no-branch-coverage")
    expect(reading.trace.uncoveredChanceNodes).toEqual(["c-cond-only"])
    // 声明分支与逐候选读数照旧落地（0 的世界线仍然可读，只是不许接管）
    expect(reading.trace.branchIds).toEqual(["world-a"])
    expect(reading.trace.candidateEvs).toEqual([{ id: "world-a", ev: null }])
  })

  it("decision 的候选全是零覆盖 ⇒ 整节点不可用（不按 tieOrder / 声明序选首候选）", () => {
    const node: ChanceNodeV1 = {
      kind: "decision",
      id: "d-zero",
      candidates: [
        { id: "0", continuation: conditionalOnly(5) },
        { id: "1", continuation: conditionalOnly(5) },
      ],
    }
    const reading = executeChance({ node, evaluateWhen: () => false, modelInput: { diceCount: 1 } })
    expect(reading.status).toBe("unavailable")
    expect(reading.reason).toBe("no-branch-coverage")
    expect(reading.chosenCandidate).toBeNull()
    expect(reading.trace.uncoveredChanceNodes).toEqual(["c-cond-only", "c-cond-only"])
  })

  it("真实零收益仍然接管：合法兜底的叶子先验为 0 ⇒ applied、EV = 0（与未覆盖是两件事）", () => {
    const zeroPayoff = (id: string): ChanceNodeV1 => ({
      kind: "chance",
      id: "c-" + id,
      event: { kind: "diceRoll", model: "uniform-dice-types/1", version: 1 },
      branches: [
        {
          id: "flagged",
          probability: 0.5,
          when: [{ field: "round", op: ">=", value: 99 }],
          continuation: { kind: "leaf", id: "l-" + id + "-flag", leaf: { id: "l", source: "llmPrior", prior: 10 } },
        },
        {
          id: "fallback",
          probability: 0.5,
          continuation: { kind: "leaf", id: "l-" + id, leaf: { id: "l", source: "llmPrior", prior: 0 } },
        },
      ],
    })
    const node: ChanceNodeV1 = {
      kind: "decision",
      id: "d-zero-payoff",
      candidates: [{ id: "0", continuation: zeroPayoff("a") }, { id: "1", continuation: zeroPayoff("b") }],
    }
    const reading = executeChance({ node, evaluateWhen: () => false, modelInput: { diceCount: 1 } })
    // 兜底参与期望 ⇒ 每个候选都是 0.5 × 0 = 0：这是**真实零收益**，照旧 applied
    expect(reading.status).toBe("applied")
    expect(reading.reason).toBeNull()
    expect(reading.ev).toBe(0)
    expect(reading.chosenCandidate).toBe("0")
    expect(reading.trace.fallbackReason).toBeNull()
    // 旧读数形状不变：没有零覆盖时键省略（不是 [])
    expect("uncoveredChanceNodes" in reading.trace).toBe(false)
  })
})

describe("实际分支解析（结果到来之后；无命中不任取）", () => {
  const node: Extract<ChanceNodeV1, { kind: "chance" }> = {
    kind: "chance",
    id: "c-match",
    event: { kind: "diceRoll", model: "uniform-dice-types/1", version: 1 },
    branches: [
      { id: "cryo", probability: 0.5, when: [{ field: "dice.cryo", op: ">=", value: 1 }], continuation: { kind: "leaf", id: "l1", leaf: { id: "l1", source: "llmPrior", prior: 1 } } },
      { id: "pyro", probability: 0.5, when: [{ field: "dice.pyro", op: ">=", value: 1 }], continuation: { kind: "leaf", id: "l2", leaf: { id: "l2", source: "llmPrior", prior: 0 } } },
    ],
  }

  it("命中 ⇒ branchId；不命中 ⇒ resolved=false（不任取）", () => {
    expect(resolveActualChanceBranch({ node, evaluateWhen: () => true })).toMatchObject({ resolved: true, branchId: "cryo" })
    expect(resolveActualChanceBranch({ node, evaluateWhen: () => false })).toMatchObject({ resolved: false, branchId: null })
  })

  it("求值器拿到的是**被考察的那条分支**（不是首条分支）", () => {
    // 只有第 2 条分支的条件为真：若实现把 branches[0] 固定传给求值器，这里会判 null
    const resolved = resolveActualChanceBranch({
      node,
      evaluateWhen: (_when, branch) => branch.id === "pyro",
    })
    expect(resolved).toEqual({ resolved: true, branchId: "pyro", evaluatorMissing: false })
  })
})

describe("模型输入的声明一致性", () => {
  it("计划声明的 drawCount 与求值输入不一致 ⇒ invalid-input（不静默改写声明）", () => {
    const node: ChanceNodeV1 = {
      kind: "chance",
      id: "c-draw",
      event: { kind: "draw", model: "hypergeometric-draw/1", version: 1, targetDefId: 332004, drawCount: 2 },
      branches: [{ id: "only", probability: 1, continuation: { kind: "leaf", id: "l", leaf: { id: "l", source: "llmPrior", prior: 1 } } }],
    }
    const reading = executeChance({
      node,
      evaluateWhen: () => true,
      modelInput: { deck: { deckSize: 10, targetCopies: 2, drawCount: 3 } },
    })
    expect(reading.status).toBe("unavailable")
    expect(reading.reason).toBe("invalid-input")
    expect(reading.trace.fallbackReason).toBe("invalid-input")
  })
})

describe("护栏", () => {
  it("点名：只有 applied 改选点 / 拒收不抽样 / trace 恒带 / 深度预算", () => {
    const guards = CHANCE_EXECUTION_GUARDS.join("\n")
    for (const needle of ["只有", "applied", "不抽样", "trace 恒带", "递归深度超", "no-branch-coverage", "末尾有唯一无条件兜底"]) {
      expect(guards).toContain(needle)
    }
  })
})
