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
 * v3-gate 测试：V3 采纳闸（快慢共用）+ 快慢双环调度。
 *
 * 覆盖口子（每条都对应一处"容易被顺手放宽"的地方）：
 * - 只有"显著更强"才采纳；inconclusive / 零信息 / 零修订 / 匹配不全 / 样本不足一律保父；
 * - **中间指标不能放行**（拉满 + inconclusive ⇒ 仍保父，且 `usedForDecision` 恒 false）；
 * - 身份/机制 no-op：planId 不同但剔除 author/createdAt 后内容相同 ⇒ 保父；
 * - 座位配对：同 seed 两座合法且"两座齐"必需，(seed,seat) 重复或缺侧 ⇒ 匹配不全；
 * - 异构公开参照：必须存在（下限恒 ≥ 2，opts 不能降到 0/1）、不得退化
 *   （显著退化 **或** 均值为负都算；纯平局不算退化、不被误称显著退化）；
 * - 调度：3 轮周期 OR fast 连续 2 次未采纳 → slow，两者同时命中 coalesce 成一个。
 */

import { describe, expect, it } from "vitest"
import {
  advanceV3Scheduler,
  executableContentIdOf,
  initialV3SchedulerState,
  isSlowDue,
  judgeV3Gate,
  judgeV3IsolatedRouteGate,
  MIN_PUBLIC_REFS_FLOOR,
  nextV3SchedulerMode,
  V3_SCHEDULER_DEFAULTS,
  type V3GateInput,
  type V3GatePoolInput,
} from "./v3-gate.js"
import type { GateSeedPair } from "../plan-gate.js"

type W = 0 | 1 | null

/**
 * 逐配对构造器。**座位会翻转"谁是赢家"**：`gateScoreOf(winner, planSide)` 在
 * `planSide = 0` 时 winner=0 得 1 分、在 `planSide = 1` 时 winner=1 才得 1 分。
 * 所以"计划胜"的 winner 值随座位变化——`winOf` / `loseOf` 把该翻转写死（传入座位号即可），
 * 避免"翻了座位没翻赢家"导致 diff 符号反转、+1 与 −1 互相抵消。
 */
const pair = (seed: number, planSide: 0 | 1, base: W, revised: W, rounds = 6): GateSeedPair =>
  ({ seed, planSide, baseWinner: base, revisedWinner: revised, baseRounds: rounds, revisedRounds: rounds })

/** 该座位上「计划执舵侧」的 winner 值 */
const planWinnerOn = (planSide: 0 | 1): 0 | 1 => (planSide === 0 ? 0 : 1)
/** 该座位上「对手」的 winner 值 */
const oppWinnerOn = (planSide: 0 | 1): 0 | 1 => (planSide === 0 ? 1 : 0)

/** child（revised）胜、parent（base）负 ⇒ diff = +1 */
const winOf = (seed: number, planSide: 0 | 1): GateSeedPair =>
  pair(seed, planSide, oppWinnerOn(planSide), planWinnerOn(planSide))
/** child 负、parent 胜 ⇒ diff = −1 */
const loseOf = (seed: number, planSide: 0 | 1): GateSeedPair =>
  pair(seed, planSide, planWinnerOn(planSide), oppWinnerOn(planSide))
/** 两局皆平 ⇒ diff = 0（零信息） */
const drawOf = (seed: number, planSide: 0 | 1): GateSeedPair => pair(seed, planSide, null, null)

/** 每个 seed 的 side0 + side1 两条（座位配对齐全） */
const seats = (seeds: readonly number[], make: (seed: number, planSide: 0 | 1) => GateSeedPair): GateSeedPair[] =>
  seeds.flatMap((seed) => [make(seed, 0), make(seed, 1)])

const evolutionPool = (pairs: GateSeedPair[], label = "E_r"): V3GatePoolInput => ({ label, kind: "evolution", pairs })
const publicRef = (pairs: GateSeedPair[], label: string): V3GatePoolInput => ({ label, kind: "public-ref", pairs })

/** 默认全绿的 base 输入：evolution 4 seed × 2 seat 全 +1；两个公开参照各 2 seed × 2 seat 全 +1 */
function adoptableInput(overrides: Partial<V3GateInput> = {}): V3GateInput {
  return {
    parentPlanId: "parent000001",
    childPlanId: "child0000001",
    pools: [
      evolutionPool([...seats([1, 2, 3, 4], winOf)]),
      publicRef([...seats([101, 102], winOf)], "ref_a"),
      publicRef([...seats([201, 202], winOf)], "ref_b"),
    ],
    ...overrides,
  }
}

describe("v3-gate：采纳判据（快慢共用）", () => {
  it("evolution 显著更强 + 异构公开参照齐备不退化 ⇒ adopt", () => {
    const result = judgeV3Gate(adoptableInput())
    expect(result.decision).toBe("adopt")
    expect(result.guard).toBeNull()
    expect(result.publicRefs).toEqual({ present: 2, required: MIN_PUBLIC_REFS_FLOOR, regressed: [] })
    // 三个池的读数都留痕
    expect(result.pools.map((p) => `${p.label}:${p.kind}:${p.n}`)).toEqual(["E_r:evolution:8", "ref_a:public-ref:4", "ref_b:public-ref:4"])
  })

  it("inconclusive ⇒ 保父（V3 不沿用旧闸的 inconclusive 放行）", () => {
    // 4 胜 4 负 ⇒ 均值 0，CI 跨 0
    const mixed = [...seats([1, 2], winOf), ...seats([3, 4], loseOf)]
    const result = judgeV3Gate(adoptableInput({ pools: [
      evolutionPool(mixed),
      publicRef([...seats([101, 102], winOf)], "ref_a"),
      publicRef([...seats([201, 202], winOf)], "ref_b"),
    ] }))
    expect(result.decision).toBe("keep-parent")
    expect(result.guard).toBe("inconclusive")
    expect(result.reason).toContain("不放行 inconclusive")
  })

  it("中间指标拉满也**不能**放行 inconclusive（且 usedForDecision 恒 false）", () => {
    const mixed = [...seats([1, 2], winOf), ...seats([3, 4], loseOf)]
    const result = judgeV3Gate(adoptableInput({
      pools: [
        evolutionPool(mixed),
        publicRef([...seats([101, 102], winOf)], "ref_a"),
        publicRef([...seats([201, 202], winOf)], "ref_b"),
      ],
      // 中间指标全部拉满：满能率 100%、分支兑现率 100%、早结束率 0%……
      intermediateEvidence: {
        r1FullEnergyRate: 1,
        branchCashRate: 1,
        avgRounds: 3.1,
        note: "ALL GREEN — but terminal pairing is inconclusive",
      },
    }))
    expect(result.decision).toBe("keep-parent")
    expect(result.guard).toBe("inconclusive")
    expect(result.intermediate).toEqual({ provided: true, usedForDecision: false })
  })

  it("evolution 显著更差 ⇒ reject 保父", () => {
    const result = judgeV3Gate(adoptableInput({ pools: [
      evolutionPool([...seats([1, 2, 3, 4], loseOf)]),
      publicRef([...seats([101, 102], winOf)], "ref_a"),
      publicRef([...seats([201, 202], winOf)], "ref_b"),
    ] }))
    expect(result.decision).toBe("keep-parent")
    expect(result.guard).toBe("reject")
  })

  it("逐配对差分恒 0（全平局）⇒ zero-information 保父", () => {
    const result = judgeV3Gate(adoptableInput({ pools: [
      evolutionPool([...seats([1, 2, 3, 4], drawOf)]),
      publicRef([...seats([101, 102], drawOf)], "ref_a"),
      publicRef([...seats([201, 202], drawOf)], "ref_b"),
    ] }))
    expect(result.decision).toBe("keep-parent")
    expect(result.guard).toBe("zero-information")
  })

  it("样本不足（evolution 合并 < 下限 / 公开参照单池 < 下限）⇒ insufficient-pairs 保父", () => {
    const tooFewEvolution = judgeV3Gate(adoptableInput({ pools: [
      evolutionPool([...seats([1, 2], winOf)]), // 4 < 8
      publicRef([...seats([101, 102], winOf)], "ref_a"),
      publicRef([...seats([201, 202], winOf)], "ref_b"),
    ] }))
    expect(tooFewEvolution.guard).toBe("insufficient-pairs")
    expect(tooFewEvolution.reason).toContain("evolution")

    const tooFewRef = judgeV3Gate(adoptableInput({ pools: [
      evolutionPool([...seats([1, 2, 3, 4], winOf)]),
      publicRef([...seats([101, 102], winOf)], "ref_a"),
      publicRef([...seats([201], winOf)], "ref_b"), // n=2 < 4
    ] }))
    expect(tooFewRef.guard).toBe("insufficient-pairs")
    expect(tooFewRef.reason).toContain("ref_b")
  })

  it("没有 evolution 池 ⇒ no-evolution-pool 保父", () => {
    const result = judgeV3Gate({
      parentPlanId: "p",
      childPlanId: "c",
      pools: [
        publicRef([...seats([101, 102], winOf)], "ref_a"),
        publicRef([...seats([201, 202], winOf)], "ref_b"),
      ],
    })
    expect(result.decision).toBe("keep-parent")
    expect(result.guard).toBe("no-evolution-pool")
  })
})

describe("v3-gate：身份/机制 no-op", () => {
  it("planId 相同 ⇒ no-op", () => {
    const result = judgeV3Gate(adoptableInput({ parentPlanId: "same", childPlanId: "same" }))
    expect(result.guard).toBe("no-op")
    expect(result.reason).toContain("planId 相同")
  })

  it("planId 不同但可执行内容相同（只改 author/createdAt）⇒ no-op", () => {
    const basePlan = {
      version: "GamePlanV2",
      planId: "aaaa",
      author: "model-a",
      createdAt: "2026-12-01T00:00:00Z",
      context: { deckCode: "D", opponent: { kind: "unknown_deck" } },
      rules: [{ priority: 1, then: { action_case: "declareEnd" }, reason: "r" }],
      opening: { chooseActive: [], mulligan: [], reroll: [] },
      phases: [],
      fallback: { policy: "conservative" },
    }
    const onlyMetadataChanged = {
      ...basePlan,
      planId: "bbbb",
      author: "model-b",
      createdAt: "2026-12-05T09:00:00Z",
      parentPlanId: null,
      derivedFromPlanId: "whatever",
    }
    const unchangedContent = executableContentIdOf(basePlan) === executableContentIdOf(onlyMetadataChanged)
    expect(unchangedContent).toBe(true)

    const result = judgeV3Gate(adoptableInput({
      parentPlanId: "aaaa",
      childPlanId: "bbbb",
      parentContentId: executableContentIdOf(basePlan),
      childContentId: executableContentIdOf(onlyMetadataChanged),
    }))
    expect(result.decision).toBe("keep-parent")
    expect(result.guard).toBe("no-op")
    expect(result.reason).toContain("可执行内容指纹相同")
  })

  it("可执行内容指纹对真实机制改动敏感（不是「什么都相同」）", () => {
    const plan = {
      version: "GamePlanV2",
      planId: "x",
      author: "a",
      createdAt: "t",
      rules: [{ priority: 1, then: { action_case: "declareEnd" }, reason: "r" }],
    }
    const changed = {
      ...plan,
      rules: [{ priority: 1, then: { action_case: "elementalTuning" }, reason: "r" }],
    }
    expect(executableContentIdOf(plan)).not.toBe(executableContentIdOf(changed))
    // 非对象输入不抛
    expect(() => executableContentIdOf(null)).not.toThrow()
    expect(() => executableContentIdOf([1, 2])).not.toThrow()
  })

  it("planId 不同且内容指纹不同 ⇒ 继续走强度判据（不误判 no-op）", () => {
    const result = judgeV3Gate(adoptableInput({ parentContentId: "id-a", childContentId: "id-b" }))
    expect(result.guard).toBeNull()
    expect(result.decision).toBe("adopt")
  })
})

describe("v3-gate：异构公开参照（必须存在 / 不得退化）", () => {
  it("公开参照池不足 ⇒ missing-public-refs 保父", () => {
    const result = judgeV3Gate(adoptableInput({ pools: [
      evolutionPool([...seats([1, 2, 3, 4], winOf)]),
      publicRef([...seats([101, 102], winOf)], "ref_a"),
    ] }))
    expect(result.decision).toBe("keep-parent")
    expect(result.guard).toBe("missing-public-refs")
    expect(result.publicRefs).toMatchObject({ present: 1, required: MIN_PUBLIC_REFS_FLOOR })
  })

  it("**不能**用 opts 把公开参照数降到 0/1（硬下限恒 ≥ 2）", () => {
    const slimPools = [
      evolutionPool([...seats([1, 2, 3, 4], winOf)]),
      publicRef([...seats([101, 102], winOf)], "ref_a"),
    ]
    for (const minPublicRefs of [0, 1]) {
      const result = judgeV3Gate(adoptableInput({ pools: slimPools }), { minPublicRefs })
      expect(result.decision).toBe("keep-parent")
      expect(result.guard).toBe("missing-public-refs")
      expect(result.publicRefs.required).toBe(MIN_PUBLIC_REFS_FLOOR)
    }
    // 往上调是允许的（更严）
    const stricter = judgeV3Gate(adoptableInput(), { minPublicRefs: 3 })
    expect(stricter.guard).toBe("missing-public-refs")
    expect(stricter.publicRefs.required).toBe(3)
  })

  it("公开参照显著退化（全负）⇒ public-ref-regressed 保父，即使 evolution 显著更强", () => {
    const result = judgeV3Gate(adoptableInput({ pools: [
      evolutionPool([...seats([1, 2, 3, 4], winOf)]),
      publicRef([...seats([101, 102], winOf)], "ref_a"),
      publicRef([...seats([201, 202], loseOf)], "ref_b"),
    ] }))
    expect(result.decision).toBe("keep-parent")
    expect(result.guard).toBe("public-ref-regressed")
    expect(result.publicRefs.regressed).toEqual(["ref_b"])
    expect(result.reason).toContain("显著退化")
  })

  it("公开参照**均值为负但未检出显著**也保父（不得因未检出显著退化就放行负向均值）", () => {
    // 3 负 1 胜 ⇒ 均值 −0.5，CI 上界 > 0（不 reject）但方向明确为负
    const negativeMean = [...seats([201, 202], loseOf), ...seats([203], winOf)]
    const input = adoptableInput({ pools: [
      evolutionPool([...seats([1, 2, 3, 4], winOf)]),
      publicRef([...seats([101, 102], winOf)], "ref_a"),
      publicRef(negativeMean, "ref_b"),
    ] })
    const result = judgeV3Gate(input)
    const refB = result.pools.find((p) => p.label === "ref_b")!
    expect(refB.judgement?.verdict).not.toBe("reject") // 未检出显著性
    expect(refB.reading!.meanDiff).toBeLessThan(0)
    expect(refB.regressed).toBe(true) // 但方向为负 ⇒ 退化
    expect(result.decision).toBe("keep-parent")
    expect(result.guard).toBe("public-ref-regressed")
    expect(result.reason).toContain("均值为负")
  })

  it("公开参照纯平局（均值 0）**不算退化**、不被误称显著退化 ⇒ 仍可 adopt", () => {
    const allDrawRefs = [
      publicRef([...seats([101, 102], drawOf)], "ref_a"),
      publicRef([...seats([201, 202], drawOf)], "ref_b"),
    ]
    const result = judgeV3Gate(adoptableInput({ pools: [
      evolutionPool([...seats([1, 2, 3, 4], winOf)]),
      ...allDrawRefs,
    ] }))
    // 两个公开参照都是零信息池：均值 0、verdict=inconclusive、regressed=false
    for (const pool of result.pools.filter((p) => p.kind === "public-ref")) {
      expect(pool.reading!.meanDiff).toBe(0)
      expect(pool.judgement?.verdict).toBe("inconclusive")
      expect(pool.regressed).toBe(false)
    }
    expect(result.guard).toBeNull()
    expect(result.decision).toBe("adopt")
  })
})

describe("v3-gate：座位配对（同 seed 两座）与匹配完整性", () => {
  it("同 seed 的 side0 + side1 合法，n 计 (seed, seat) 两条", () => {
    const result = judgeV3Gate(adoptableInput())
    expect(result.pools[0].n).toBe(8) // 4 seed × 2 seat
    expect(result.decision).toBe("adopt")
  })

  it("(seed, seat) 重复 ⇒ incomplete-matching 保父", () => {
    const duplicated = [
      ...seats([1, 2, 3, 4], winOf),
      winOf(1, 0), // seed 1 side 0 再来一条
    ]
    const result = judgeV3Gate(adoptableInput({ pools: [
      evolutionPool(duplicated),
      publicRef([...seats([101, 102], winOf)], "ref_a"),
      publicRef([...seats([201, 202], winOf)], "ref_b"),
    ] }))
    expect(result.decision).toBe("keep-parent")
    expect(result.guard).toBe("incomplete-matching")
    expect(result.reason).toContain("duplicate (seed, seat)")
  })

  it("座位缺侧（只有 side0）⇒ incomplete-matching 保父", () => {
    const singleSeat = [1, 2, 3, 4].map((s) => winOf(s, 0))
    const result = judgeV3Gate(adoptableInput({ pools: [
      evolutionPool(singleSeat),
      publicRef([...seats([101, 102], winOf)], "ref_a"),
      publicRef([...seats([201, 202], winOf)], "ref_b"),
    ] }))
    expect(result.decision).toBe("keep-parent")
    expect(result.guard).toBe("incomplete-matching")
    expect(result.reason).toContain("lack a seat pair")
  })

  it("requireSeatPairs:false 允许单座批跑（声明批跑形态，不是放宽统计门）", () => {
    const singleSeat = (len: number, base: number) =>
      Array.from({ length: len }, (_, i) => winOf(base + i, 0))
    const result = judgeV3Gate({
      parentPlanId: "p",
      childPlanId: "c",
      pools: [
        evolutionPool(singleSeat(8, 1)),
        publicRef(singleSeat(4, 101), "ref_a"),
        publicRef(singleSeat(4, 201), "ref_b"),
      ],
    }, { requireSeatPairs: false })
    expect(result.decision).toBe("adopt")
  })

  it("evolution 各池 seed 集不一致 ⇒ incomplete-matching 保父", () => {
    const result = judgeV3Gate(adoptableInput({ pools: [
      evolutionPool([...seats([1, 2, 3, 4], winOf)], "E_r"),
      evolutionPool([...seats([1, 2, 3, 5], winOf)], "E_r2"), // 5 vs 4
      publicRef([...seats([101, 102], winOf)], "ref_a"),
      publicRef([...seats([201, 202], winOf)], "ref_b"),
    ] }))
    expect(result.decision).toBe("keep-parent")
    expect(result.guard).toBe("incomplete-matching")
    expect(result.reason).toContain("seed set")
  })

  it("多 evolution 池形状相同 ⇒ 合并成一份配对样本（合并后更强也可能 adopt）", () => {
    const result = judgeV3Gate(adoptableInput({ pools: [
      evolutionPool([...seats([1, 2], winOf)], "E_r"),
      evolutionPool([...seats([1, 2], winOf)], "E_r2"),
      publicRef([...seats([101, 102], winOf)], "ref_a"),
      publicRef([...seats([201, 202], winOf)], "ref_b"),
    ] }))
    expect(result.decision).toBe("adopt")
    // 合并样本 = 2 seed × 2 seat × 2 池 = 8
    expect(result.pools.filter((p) => p.kind === "evolution").map((p) => p.n)).toEqual([4, 4])
  })

  it("never-throw：畸形池 / 畸形配对 / null 池不抛（一律保父，且不被静默忽略）", () => {
    const dirty = {
      parentPlanId: "p",
      childPlanId: "c",
      pools: [
        { label: "bad", kind: "evolution", pairs: [null, {}, { seed: "x" }] },
        { label: "shapes", kind: "public-ref", pairs: [{ seed: 1, planSide: 5, baseWinner: 9, revisedWinner: -1, baseRounds: "x", revisedRounds: null }] },
        null,
      ],
    } as unknown as V3GateInput
    expect(() => judgeV3Gate(dirty)).not.toThrow()
    const result = judgeV3Gate(dirty)
    expect(result.decision).toBe("keep-parent")
    // 守卫顺序：公开参照数先命中（这里只有 1 个 kind:"public-ref"；null 池按 evolution 计）。
    // 关键不是具体守卫名，而是**没有静默通过**。
    expect(["missing-public-refs", "incomplete-matching"]).toContain(result.guard)

    // 把公开参照凑够 2 个后：畸形池必须以 incomplete-matching 挡住（不被丢弃、不被当成通过）
    const dirtyButEnoughRefs = {
      parentPlanId: "p",
      childPlanId: "c",
      pools: [
        { label: "bad", kind: "evolution", pairs: [null, {}, { seed: "x" }] },
        { label: "ref_a", kind: "public-ref", pairs: [...seats([101, 102], winOf)] },
        { label: "ref_b", kind: "public-ref", pairs: [...seats([201, 202], winOf)] },
        null,
      ],
    } as unknown as V3GateInput
    const gated = judgeV3Gate(dirtyButEnoughRefs)
    expect(gated.decision).toBe("keep-parent")
    expect(gated.guard).toBe("incomplete-matching")
    // 结构化读数里能直接看到是哪个池 malformed（不去断言被截断的人读 reason）
    expect(gated.pools.some((p) => p.issues.some((issue) => issue.includes("malformed pool")))).toBe(true)
  })
})

describe("v3-gate：快慢双环调度（纯状态）", () => {
  it("初始走 fast；连续 3 轮后才按周期走 slow", () => {
    let state = initialV3SchedulerState()
    expect(nextV3SchedulerMode(state)).toMatchObject({ mode: "fast", reasons: [] })
    // 三轮 fast 采纳（streak 恒 0）
    for (let i = 0; i < 3; i++) {
      expect(nextV3SchedulerMode(state).mode).toBe("fast")
      state = advanceV3Scheduler(state, { kind: "fast", decision: "adopt" })
      expect(state.fastRejectedStreak).toBe(0)
    }
    expect(state).toEqual({ round: 3, lastSlowRound: 0, fastRejectedStreak: 0 })
    const due = nextV3SchedulerMode(state)
    expect(due.mode).toBe("slow")
    expect(due.reasons).toEqual(["rounds-since-slow 3 >= 3"])
    expect(isSlowDue(state)).toBe(true)
  })

  it("fast 连续 2 次未采纳 ⇒ 提前走 slow（不等周期）", () => {
    let state = initialV3SchedulerState()
    state = advanceV3Scheduler(state, { kind: "fast", decision: "keep-parent" })
    expect(nextV3SchedulerMode(state)).toMatchObject({ mode: "fast" })
    state = advanceV3Scheduler(state, { kind: "fast", decision: "keep-parent" })
    const due = nextV3SchedulerMode(state)
    expect(due.mode).toBe("slow")
    expect(due.reasons).toEqual([`fast-rejected-streak 2 >= ${V3_SCHEDULER_DEFAULTS.fastRejectLimit}`])
  })

  it("两条触发条件同时成立 ⇒ coalesce 成一个 slow（两条理由并列，不是两次 slow）", () => {
    const state = { round: 3, lastSlowRound: 0, fastRejectedStreak: 2 }
    const due = nextV3SchedulerMode(state)
    expect(due.mode).toBe("slow")
    expect(due.reasons).toEqual(["rounds-since-slow 3 >= 3", "fast-rejected-streak 2 >= 2"])
    // 只返回一个 mode（调用方据此只跑一轮 slow）
    expect(due.mode).not.toBe("slow+slow")
  })

  it("slow 结算：lastSlowRound 更新到本轮、streak 复位、round +1", () => {
    const before = { round: 2, lastSlowRound: 0, fastRejectedStreak: 2 }
    const after = advanceV3Scheduler(before, { kind: "slow", decision: "keep-parent" })
    expect(after).toEqual({ round: 3, lastSlowRound: 3, fastRejectedStreak: 0 })
    // slow 之后不再立刻 slow（周期重新起算）
    expect(nextV3SchedulerMode(after).mode).toBe("fast")
  })

  it("fast 采纳即复位 streak；未采纳才累加", () => {
    let state = { round: 1, lastSlowRound: 0, fastRejectedStreak: 1 }
    state = advanceV3Scheduler(state, { kind: "fast", decision: "adopt" })
    expect(state.fastRejectedStreak).toBe(0)
    state = advanceV3Scheduler(state, { kind: "fast", decision: "keep-parent" })
    expect(state.fastRejectedStreak).toBe(1)
  })

  it("纯函数：advance 不改入参、next 只读", () => {
    const before = { round: 1, lastSlowRound: 0, fastRejectedStreak: 1 }
    const snapshot = { ...before }
    advanceV3Scheduler(before, { kind: "fast", decision: "keep-parent" })
    nextV3SchedulerMode(before)
    expect(before).toEqual(snapshot)
  })

  it("自定义节律（slowEveryRounds / fastRejectLimit）生效", () => {
    const state = { round: 2, lastSlowRound: 0, fastRejectedStreak: 0 }
    expect(nextV3SchedulerMode(state, { slowEveryRounds: 5 }).mode).toBe("fast")
    expect(nextV3SchedulerMode(state, { slowEveryRounds: 2 }).mode).toBe("slow")
    expect(nextV3SchedulerMode({ round: 0, lastSlowRound: 0, fastRejectedStreak: 1 }, { fastRejectLimit: 1 }).mode).toBe("slow")
  })

  it("clusterBySeed=true 透传进合并池与单池读数，缺省保持不透传", () => {
    const input: V3GateInput = {
      parentPlanId: "p0",
      childPlanId: "c1",
      pools: [
        evolutionPool([
          ...seats([1, 2, 3, 4], winOf),
          ...seats([5, 6], loseOf),
        ], "evo-a"),
        evolutionPool([
          ...seats([1, 2, 3, 4], winOf),
          ...seats([5, 6], loseOf),
        ], "evo-b"),
        publicRef(seats([1, 2, 3], winOf), "pub-a"),
        publicRef(seats([1, 2, 3], winOf), "pub-b"),
      ],
    }
    const unclustered = judgeV3Gate(input)
    expect(unclustered.pools[0]!.reading?.method.clusterBySeed).toBeUndefined()
    const clustered = judgeV3Gate(input, { clusterBySeed: true })
    expect(clustered.pools[0]!.reading?.method.clusterBySeed).toBe(true)
    expect(clustered.decision).toBe("keep-parent")
    expect(clustered.guard).toBe("inconclusive")
  })
})

describe("v3-gate：judgeV3IsolatedRouteGate（独立 Single 单池判闸）", () => {
  it("无需公开参照即可对显著变强的独立路由采纳；拒绝 no-op / zero-information / reject / inconclusive / incomplete", () => {
    expect(judgeV3IsolatedRouteGate({
      parentPlanId: "p1",
      childPlanId: "c1",
      pool: evolutionPool(seats([1, 2, 3, 4], winOf), "train-water"),
    })).toMatchObject({ decision: "adopt", guard: null, publicRefs: { present: 0, required: 0, regressed: [] } })

    expect(judgeV3IsolatedRouteGate({
      parentPlanId: "p1",
      childPlanId: "p1",
      pool: evolutionPool(seats([1, 2, 3, 4], winOf), "train-water"),
    })).toMatchObject({ decision: "keep-parent", guard: "no-op" })

    expect(judgeV3IsolatedRouteGate({
      parentPlanId: "p1",
      childPlanId: "c1",
      pool: evolutionPool(seats([1, 2, 3, 4], drawOf), "train-water"),
    })).toMatchObject({ decision: "keep-parent", guard: "zero-information" })

    expect(judgeV3IsolatedRouteGate({
      parentPlanId: "p1",
      childPlanId: "c1",
      pool: evolutionPool(seats([1, 2, 3, 4], loseOf), "train-water"),
    })).toMatchObject({ decision: "keep-parent", guard: "reject" })

    expect(judgeV3IsolatedRouteGate({
      parentPlanId: "p1",
      childPlanId: "c1",
      pool: evolutionPool([...seats([1, 2], winOf), ...seats([3, 4], loseOf)], "train-water"),
    })).toMatchObject({ decision: "keep-parent", guard: "inconclusive" })

    expect(judgeV3IsolatedRouteGate({
      parentPlanId: "p1",
      childPlanId: "c1",
      pool: evolutionPool([winOf(1, 0), winOf(2, 1), winOf(3, 0), winOf(4, 1)], "train-water"),
    })).toMatchObject({ decision: "keep-parent", guard: "incomplete-matching" })
  })
})
