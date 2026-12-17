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
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

/**
 * V4 全周期状态机结构校验（`v4-stage-gate.ts`）的离线用例。
 *
 * 覆盖四类判据的正/负形态，以及口径里最容易误杀的两处：
 * ① 非 `round` 字段/动态引用一律按「可能成立」放行（不误杀合法计划树）；
 * ② 「仅 round == 1」必须按**可证明不可能**判定 —— 边转移不重新检查 `entry_when`，
 *    所以 R1 锁死的意图仍可被 R2 之后的出边切进来，G4 不能只看 `entry_when`。
 */

import { describe, expect, it } from "vitest"
import {
  V4_LATE_STAGE_CLASSES,
  V4_STAGE_CLASSES,
  enterableAfterRoundOne,
  generalStageCoverageIssueLines,
  generalStageCoverageIssues,
  lateEnterableIntentIds,
  whenPossibleAfterRoundOne,
} from "./v4-stage-gate.js"
import type { PlanIntentV2 } from "./game-plan-v2.js"

const ROUND_IS_1 = { field: "round", op: "==", value: 1 } as const

interface IntentInput {
  id: string
  phaseClass?: "opening" | "convert" | "close" | string
  entry_when?: readonly unknown[]
  next?: readonly { condition?: readonly unknown[], to: string }[]
  success_when?: readonly unknown[]
}

function intent(input: IntentInput): Record<string, unknown> {
  return {
    id: input.id,
    entry_priority: 100,
    rules: [],
    ...(input.phaseClass === undefined ? {} : { phaseClass: input.phaseClass }),
    ...(input.entry_when === undefined ? {} : { entry_when: input.entry_when }),
    ...(input.next === undefined
      ? {}
      : { next: input.next.map((edge, index) => ({ condition: edge.condition ?? [], to: edge.to, priority: 100 - index })) }),
    ...(input.success_when === undefined ? {} : { success_when: input.success_when }),
  }
}

function plan(intents: readonly unknown[]): Record<string, unknown> {
  return { version: "GamePlanV2", planId: "p", intents }
}

/**
 * 一份**全绿**的三阶段意图图：
 * opening（R1 开局分叉）→ convert（R2 起，中盘换轴）→ close（R3 起，残局锁定）。
 */
function greenIntents(): Record<string, unknown>[] {
  return [
    intent({
      id: "open_fork",
      phaseClass: "opening",
      entry_when: [ROUND_IS_1],
      next: [{ condition: [{ field: "round", op: ">=", value: 2 }], to: "convert_axis" }],
    }),
    intent({
      id: "convert_axis",
      phaseClass: "convert",
      entry_when: [{ field: "round", op: ">=", value: 2 }],
      next: [{ condition: [{ field: "round", op: ">=", value: 3 }], to: "close_lethal" }],
    }),
    intent({
      id: "close_lethal",
      phaseClass: "close",
      entry_when: [{ field: "round", op: ">=", value: 3 }],
      success_when: [{ field: "opponent.active.hp", op: "<=", value: 0 }],
    }),
  ]
}

const paths = (issues: readonly { path: string }[]): string[] => issues.map((issue) => issue.path)
const messages = (issues: readonly { message: string }[]): string => issues.map((issue) => issue.message).join(" | ")

describe("V4 全周期结构校验：正形态", () => {
  it("三阶段齐备 + 跨阶段出边 + convert/close 都能在 R2 之后进入 ⇒ 零 issue", () => {
    expect(generalStageCoverageIssues(plan(greenIntents()))).toEqual([])
    expect(generalStageCoverageIssueLines(plan(greenIntents()))).toEqual([])
  })

  it("三条闭集/常量与 game-plan-v2 的 IntentPhaseClassV4 逐值一致", () => {
    expect([...V4_STAGE_CLASSES]).toEqual(["opening", "convert", "close"])
    expect([...V4_LATE_STAGE_CLASSES]).toEqual(["convert", "close"])
  })

  it("非 V2 计划（GamePlanV1 无 intents）不判红：本检查只管 V2 意图图", () => {
    expect(generalStageCoverageIssues({ version: "GamePlanV1", planId: "p" })).toEqual([])
    expect(generalStageCoverageIssues(null)).toEqual([])
    expect(generalStageCoverageIssues("nope")).toEqual([])
  })

  it("R1 锁死的 openings 允许只在 R1 进入（opening 不进 late 必需集）", () => {
    const intents = greenIntents().map((raw) =>
      (raw as { id: string }).id === "open_fork" ? { ...raw, entry_when: [ROUND_IS_1] } : raw,
    )
    expect(generalStageCoverageIssues(plan(intents))).toEqual([])
  })

  it("entry_when 全为恒真（省略）时三个阶段都能进 ⇒ 零 issue", () => {
    const intents = [
      intent({ id: "a", phaseClass: "opening", next: [{ to: "b" }] }),
      intent({ id: "b", phaseClass: "convert", next: [{ to: "c" }] }),
      intent({ id: "c", phaseClass: "close", success_when: [{ field: "round", op: ">=", value: 4 }] }),
    ]
    expect(generalStageCoverageIssues(plan(intents))).toEqual([])
  })
})

describe("V4 全周期结构校验：G1 标签齐备", () => {
  it("意图缺 phaseClass ⇒ 逐条报路径（不阻断其他判据）", () => {
    const intents = greenIntents()
    delete (intents[1] as { phaseClass?: unknown }).phaseClass
    const issues = generalStageCoverageIssues(plan(intents))
    expect(paths(issues)).toContain("intents[1].phaseClass")
    expect(messages(issues)).toContain("must declare `phaseClass`")
  })

  it("未知 phaseClass 值不被本模块当成某一类（取值域由 validate.ts 报）", () => {
    const intents = greenIntents()
    ;(intents[1] as { phaseClass?: unknown }).phaseClass = "midgame"
    const issues = generalStageCoverageIssues(plan(intents))
    // 既报「没声明标签」（值不合法等于未标注），也报「缺 convert 阶段」
    expect(paths(issues)).toContain("intents[1].phaseClass")
    expect(messages(issues)).toContain("no `convert` intent")
  })
})

describe("V4 全周期结构校验：G2 三类都出现", () => {
  it("缺 convert ⇒ 报一条", () => {
    const intents = greenIntents().filter((raw) => (raw as { id: string }).id !== "convert_axis")
    const issues = generalStageCoverageIssues(plan(intents))
    const missing = issues.filter((issue) => issue.message.includes("no `convert` intent"))
    expect(missing).toHaveLength(1)
    expect(missing[0]!.path).toBe("intents")
  })

  it("只有 opening（提案点名的失效形态）⇒ 同时报缺 convert / 缺 close 与仅-R1", () => {
    const intents = [
      intent({ id: "opening_only", phaseClass: "opening", entry_when: [ROUND_IS_1] }),
    ]
    const issues = generalStageCoverageIssues(plan(intents))
    const text = messages(issues)
    expect(text).toContain("no `convert` intent")
    expect(text).toContain("no `close` intent")
  })

  it("intents 缺失或空数组 ⇒ 一条「必须是全周期状态机」", () => {
    for (const value of [undefined, []]) {
      const raw: Record<string, unknown> = { version: "GamePlanV2", planId: "p" }
      if (value !== undefined) raw.intents = value
      const issues = generalStageCoverageIssues(raw)
      expect(issues).toHaveLength(1)
      expect(issues[0]!.path).toBe("intents")
      expect(issues[0]!.message).toContain("full-cycle intent mesh")
    }
  })
})

describe("V4 全周期结构校验：G3 转移出边", () => {
  it("完全没有 next 边 ⇒ 报「没有任何出边」", () => {
    const intents = [
      intent({ id: "a", phaseClass: "opening", success_when: [{ field: "round", op: ">=", value: 2 }] }),
      intent({ id: "b", phaseClass: "convert", entry_when: [{ field: "round", op: ">=", value: 2 }], success_when: [{ field: "round", op: ">=", value: 3 }] }),
      intent({ id: "c", phaseClass: "close", entry_when: [{ field: "round", op: ">=", value: 3 }], success_when: [{ field: "round", op: ">=", value: 4 }] }),
    ]
    const text = messages(generalStageCoverageIssues(plan(intents)))
    expect(text).toContain("declares no `next` out-edge at all")
  })

  it("出边只在同一阶段内部打转 ⇒ 报「没有跨阶段出边」", () => {
    const intents = [
      intent({ id: "a", phaseClass: "opening", entry_when: [ROUND_IS_1], next: [{ to: "a2" }] }),
      intent({ id: "a2", phaseClass: "opening", entry_when: [ROUND_IS_1], next: [{ to: "a" }] }),
      intent({ id: "b", phaseClass: "convert", entry_when: [{ field: "round", op: ">=", value: 2 }], success_when: [{ field: "round", op: ">=", value: 3 }] }),
      intent({ id: "c", phaseClass: "close", entry_when: [{ field: "round", op: ">=", value: 3 }], success_when: [{ field: "round", op: ">=", value: 4 }] }),
    ]
    expect(messages(generalStageCoverageIssues(plan(intents)))).toContain("no cross-stage out-edge")
  })
})

describe("V4 全周期结构校验：G4 拒绝仅 round == 1", () => {
  it("三个意图全挂 round == 1（提案点名的 game-0001 R2..R5 无意图形态）⇒ 报 convert/close 都进不去", () => {
    const intents = [
      intent({ id: "r1_ramp", phaseClass: "opening", entry_when: [ROUND_IS_1] }),
      intent({ id: "r1_burst", phaseClass: "convert", entry_when: [ROUND_IS_1] }),
      intent({ id: "r1_close", phaseClass: "close", entry_when: [ROUND_IS_1] }),
    ]
    const text = messages(generalStageCoverageIssues(plan(intents)))
    expect(text).toContain("no `convert` intent can become active after round 1")
    expect(text).toContain("no `close` intent can become active after round 1")
    expect(text).toContain("only covers `round == 1`")
  })

  it("convert 的 entry_when 锁 R1，但 opening 的 R2 出边能切进来 ⇒ 不判红（边转移不复查 entry_when）", () => {
    const intents = [
      intent({ id: "open", phaseClass: "opening", entry_when: [ROUND_IS_1], next: [{ condition: [{ field: "round", op: ">=", value: 2 }], to: "convert" }] }),
      intent({ id: "convert", phaseClass: "convert", entry_when: [ROUND_IS_1], next: [{ condition: [{ field: "self.active.hp", op: "<=", value: 4 }], to: "close" }] }),
      intent({ id: "close", phaseClass: "close", entry_when: [{ field: "round", op: ">=", value: 3 }], success_when: [{ field: "round", op: ">=", value: 5 }] }),
    ]
    expect(generalStageCoverageIssues(plan(intents))).toEqual([])
  })

  it("出边条件也锁 R1 ⇒ 该转移永远走不到，convert/close 仍判红", () => {
    const intents = [
      intent({ id: "open", phaseClass: "opening", entry_when: [], next: [{ condition: [ROUND_IS_1], to: "convert" }] }),
      intent({ id: "convert", phaseClass: "convert", entry_when: [ROUND_IS_1], next: [{ condition: [ROUND_IS_1], to: "close" }] }),
      intent({ id: "close", phaseClass: "close", entry_when: [ROUND_IS_1], success_when: [{ field: "round", op: ">=", value: 5 }] }),
    ]
    const text = messages(generalStageCoverageIssues(plan(intents)))
    expect(text).toContain("no `convert` intent can become active after round 1")
    expect(text).toContain("no `close` intent can become active after round 1")
  })

  it("close 只在 R2 进得去（不是只在 R3）也算通过：判据是「R2 之后」，不是「R3 之后」", () => {
    const intents = [
      intent({ id: "open", phaseClass: "opening", entry_when: [ROUND_IS_1], next: [{ condition: [{ field: "round", op: ">=", value: 2 }], to: "convert" }] }),
      intent({ id: "convert", phaseClass: "convert", entry_when: [{ field: "round", op: "==", value: 2 }], next: [{ to: "close" }] }),
      intent({ id: "close", phaseClass: "close", entry_when: [{ field: "round", op: ">=", value: 2 }], success_when: [{ field: "round", op: ">=", value: 5 }] }),
    ]
    expect(generalStageCoverageIssues(plan(intents))).toEqual([])
  })
})

describe("V4 全周期结构校验：非 close 意图必须有退出口", () => {
  it("opening 既无出边也无判定 ⇒ 报「会卡死」", () => {
    const intents = [
      intent({ id: "open", phaseClass: "opening", entry_when: [ROUND_IS_1] }),
      intent({ id: "convert", phaseClass: "convert", entry_when: [{ field: "round", op: ">=", value: 2 }], next: [{ to: "close" }] }),
      intent({ id: "close", phaseClass: "close", entry_when: [{ field: "round", op: ">=", value: 3 }], success_when: [{ field: "round", op: ">=", value: 4 }] }),
    ]
    const issues = generalStageCoverageIssues(plan(intents))
    expect(paths(issues)).toContain("intents[0].next")
    expect(messages(issues)).toContain("declared exit")
  })

  it("close 可以是终点（无出边、无判定也不报）", () => {
    const intents = [
      intent({ id: "open", phaseClass: "opening", entry_when: [ROUND_IS_1], next: [{ condition: [{ field: "round", op: ">=", value: 2 }], to: "convert" }] }),
      intent({ id: "convert", phaseClass: "convert", entry_when: [{ field: "round", op: ">=", value: 2 }], next: [{ to: "close" }] }),
      intent({ id: "close", phaseClass: "close", entry_when: [{ field: "round", op: ">=", value: 3 }] }),
    ]
    expect(generalStageCoverageIssues(plan(intents))).toEqual([])
  })
})

describe("round 条件的可满足性口径（保守：只排除可证明不可能的）", () => {
  it("整数域 r >= 2 上逐个算子", () => {
    const cond = (op: string, value: unknown) => [{ field: "round", op, value }] as never
    // 不可能（R2 之后）
    expect(whenPossibleAfterRoundOne(cond("==", 1))).toBe(false)
    expect(whenPossibleAfterRoundOne(cond("<=", 1))).toBe(false)
    expect(whenPossibleAfterRoundOne(cond("<", 2))).toBe(false)
    expect(whenPossibleAfterRoundOne(cond("<", 1))).toBe(false)
    // 可能
    expect(whenPossibleAfterRoundOne(cond("==", 2))).toBe(true)
    expect(whenPossibleAfterRoundOne(cond("<=", 2))).toBe(true)
    expect(whenPossibleAfterRoundOne(cond("<", 3))).toBe(true)
    expect(whenPossibleAfterRoundOne(cond(">=", 2))).toBe(true)
    expect(whenPossibleAfterRoundOne(cond(">", 2))).toBe(true)
    expect(whenPossibleAfterRoundOne(cond(">=", 9))).toBe(true)
    expect(whenPossibleAfterRoundOne(cond("!=", 2))).toBe(true)
  })

  it("非 round 字段 / 动态引用 / 未知识别一律放行（不误杀）", () => {
    expect(whenPossibleAfterRoundOne([{ field: "self.active.hp", op: "<=", value: 1 }])).toBe(true)
    expect(whenPossibleAfterRoundOne([{ field: "round", op: "==", value: "$self.round" }])).toBe(true)
    expect(whenPossibleAfterRoundOne([{ field: "round", op: "==", value: 1 }, { field: "self.active.hp", op: ">", value: 0 }])).toBe(false)
  })

  it("anyOf：任一成员可能成立 ⇒ 整组可能成立（members 是原子条件）", () => {
    expect(whenPossibleAfterRoundOne([{ anyOf: [{ field: "round", op: "==", value: 1 } as never] }])).toBe(false)
    expect(
      whenPossibleAfterRoundOne([
        { anyOf: [{ field: "round", op: "==", value: 1 } as never, { field: "round", op: ">=", value: 3 } as never] },
      ]),
    ).toBe(true)
  })

  it("省略/空 when 是恒真 ⇒ 可能成立", () => {
    expect(whenPossibleAfterRoundOne(undefined)).toBe(true)
    expect(whenPossibleAfterRoundOne([])).toBe(true)
    expect(enterableAfterRoundOne({ entryWhen: [] })).toBe(true)
  })
})

describe("可达闭包（lateEnterableIntentIds）", () => {
  it("只沿条件可满足的边传播；指不到的意图不在集合里", () => {
    const intents = [
      { id: "a", entry_when: [], next: [{ condition: [{ field: "round", op: ">=", value: 2 }], to: "b", priority: 1 }] },
      { id: "b", entry_when: [ROUND_IS_1], next: [], priority: 1, rules: [] },
      { id: "c", entry_when: [ROUND_IS_1], next: [], priority: 1, rules: [] },
    ] as unknown as PlanIntentV2[]
    const reached = lateEnterableIntentIds(intents)
    expect([...reached].sort()).toEqual(["a", "b"])
  })
})
