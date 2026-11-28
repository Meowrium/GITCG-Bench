// Copyright (C) 2026 Meowrium
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.

/**
 * L3 链层 **rollout 层**单测（引擎外）：用 fake digest + fake `stateProvider` 驱动
 * `ChainProbePolicy` —— 里程碑推进检测（`at:"before"/"after"`）、horizon 闸、完成态收割、
 * 单步强制与诊断汇总；**stateProvider 未装配必须显式失败**（不静默退化）。
 *
 * 真引擎（`runChainProbeRollout` 的续打）不在此单测范围（走冒烟 / 集成）。
 */

import { describe, expect, it } from "vitest"

import type { GameData, GameState } from "@gi-tcg/core"
import type { PbViewState } from "../../runtime/plan-oneshot/fields.js"
import type { PolicyDecision, PolicyDecisionContext, PolicyTurnDigest } from "../../runtime/policy/types.js"
import {
  ChainProbePolicy,
  effectiveBatchSize,
  pairedDiffCi95,
  smoothedBatchBootstrapCi,
  type ChainProbeSpec,
} from "./chain-probe.js"
import type { ChainAnchorDeps } from "./chain-attribution.js"
import type { PolicyLike } from "../../runtime/io/policy-player-io.js"

// ── fakes ────────────────────────────────────────────────────────────────────

const fakeDeps: ChainAnchorDeps = {
  expose: (_side, state) =>
    ({
      roundNumber: (state as unknown as { roundNumber: number }).roundNumber,
      player: [{}, {}],
    }) as unknown as PbViewState,
  gameData: {} as GameData,
}

const stateOf = (roundNumber: number) => ({ roundNumber }) as unknown as GameState

const contextOf = (provider: () => GameState): PolicyDecisionContext =>
  ({ stateProvider: provider }) as unknown as PolicyDecisionContext

interface FakeCandidate {
  candidate_id: string
  action_case: string
  skill_definition_id?: number
  card_definition_id?: number
}

function digestOf(round: number, candidates: FakeCandidate[]): PolicyTurnDigest {
  return {
    round,
    turn: 0,
    self_summary: {},
    opponent_summary: {},
    resource_summary: {},
    candidate_actions: candidates.map((c) => ({
      ...c,
      notes: ["validity=VALID"],
    })),
  } as unknown as PolicyTurnDigest
}

/** 记录调用并按「第一个候选」作答的假 π_ref。 */
class RecordingPolicy implements PolicyLike {
  readonly calls: number[] = []
  choose(digest: PolicyTurnDigest): PolicyDecision {
    this.calls.push(digest.round)
    const first = digest.candidate_actions[0]
    return { selectedCandidateId: first ? String(first.candidate_id) : null, ranked: [] }
  }
}

const SKILL = (id: number, candidateId = String(id)): FakeCandidate => ({
  candidate_id: candidateId,
  action_case: "useSkill",
  skill_definition_id: id,
})

const roundAtLeast = (n: number) => [{ field: "round", op: ">=", value: n }]

function specOf(overrides: Partial<ChainProbeSpec> = {}): ChainProbeSpec {
  return {
    side: 0,
    steps: [
      { step_index: 0, identity: "useSkill#1000", milestone: { when: roundAtLeast(2) as never, at: "after" } },
    ],
    completionWindow: 2,
    startRound: 1,
    gameData: {} as GameData,
    deps: fakeDeps,
    ...overrides,
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. stateProvider 未装配 ⇒ 显式失败
// ─────────────────────────────────────────────────────────────────────────────

describe("ChainProbePolicy：stateProvider 装配纪律", () => {
  it("context 缺 stateProvider ⇒ 抛错 + 计数（绝不静默退化成平局）", () => {
    const probe = new ChainProbePolicy(new RecordingPolicy(), specOf())
    expect(() => probe.choose(digestOf(1, [SKILL(1000)]), {} as PolicyDecisionContext)).toThrow(/stateProvider/)
    expect(probe.diagnostics.missing_state_provider).toBe(1)
  })

  it("context 整体缺失 ⇒ 同样抛错", () => {
    const probe = new ChainProbePolicy(new RecordingPolicy(), specOf())
    expect(() => probe.choose(digestOf(1, [SKILL(1000)]))).toThrow(/stateProvider/)
  })

  it("装配后正常作答（base 被调用）", () => {
    const base = new RecordingPolicy()
    const probe = new ChainProbePolicy(base, specOf())
    const decision = probe.choose(digestOf(1, [SKILL(1000)]), contextOf(() => stateOf(1)))
    expect(decision.selectedCandidateId).toBe("1000")
    expect(base.calls).toEqual([1])
    expect(probe.diagnostics.chooses).toBe(1)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 2. 里程碑推进检测
// ─────────────────────────────────────────────────────────────────────────────

describe("里程碑推进检测（at: after / before）", () => {
  it("ordinal 0 起即可检测（状态已满足 ⇒ 立即完成）", () => {
    const round = 2 // startRound=1、window=2 ⇒ 在 horizon 内
    const probe = new ChainProbePolicy(new RecordingPolicy(), specOf())
    probe.choose(digestOf(round, [SKILL(1000)]), contextOf(() => stateOf(round)))
    expect(probe.completedSteps).toEqual([0])
    expect(probe.harvest).not.toBeNull()
  })

  it("at:\"after\"：完成检测发生在行动结算后的下一决策点（gate 之后）", () => {
    let round = 1
    const probe = new ChainProbePolicy(
      new RecordingPolicy(),
      specOf({
        steps: [
          { step_index: 0, identity: "useSkill#1000", milestone: { when: roundAtLeast(2) as never, at: "after" } },
          { step_index: 1, identity: "useSkill#1001", milestone: { when: roundAtLeast(3) as never, at: "after" } },
        ],
      }),
    )
    // ordinal 0：round=1（m1 未成立；m2 gate 未开）
    probe.choose(digestOf(round, [SKILL(1000)]), contextOf(() => stateOf(round)))
    expect(probe.completedSteps).toEqual([])
    // ordinal 1：round=2 ⇒ m1 成立（gate=−1，after 允许 ordinal>−1）；m2 的 gate=1 ⇒ after 要求 ordinal>1 ⇒ 本 ordinal 不检测
    round = 2
    probe.choose(digestOf(round, [SKILL(1001, "s1")]), contextOf(() => stateOf(round)))
    expect(probe.completedSteps).toEqual([0])
    // ordinal 2：round=3 ⇒ m2 成立（gate=1 ⇒ ordinal 2 > 1 允许）
    round = 3
    probe.choose(digestOf(round, [SKILL(1001, "s2")]), contextOf(() => stateOf(round)))
    expect(probe.completedSteps).toEqual([0, 1])
  })

  it("at:\"before\"：同一 ordinal（gate 当次）即可检测", () => {
    let round = 1
    const probe = new ChainProbePolicy(
      new RecordingPolicy(),
      specOf({
        steps: [
          { step_index: 0, identity: "useSkill#1000", milestone: { when: roundAtLeast(2) as never, at: "after" } },
          { step_index: 1, identity: "useSkill#1001", milestone: { when: roundAtLeast(3) as never, at: "before" } },
        ],
      }),
    )
    probe.choose(digestOf(round, [SKILL(1000)]), contextOf(() => stateOf(round)))
    expect(probe.completedSteps).toEqual([])
    round = 2
    probe.choose(digestOf(round, [SKILL(1000, "a")]), contextOf(() => stateOf(round)))
    expect(probe.completedSteps).toEqual([0])
    // step1 的 gate = 1；at="before" ⇒ ordinal>=1 即可，round=3 成立 ⇒ 与 step0 的检测同链推进
    round = 3
    probe.choose(digestOf(round, [SKILL(1001)]), contextOf(() => stateOf(round)))
    expect(probe.completedSteps).toEqual([0, 1])
  })

  it("同一 ordinal 可连推多步（at=\"before\" 且里程碑同时成立）", () => {
    const probe = new ChainProbePolicy(
      new RecordingPolicy(),
      specOf({
        steps: [
          { step_index: 0, identity: "useSkill#1000", milestone: { when: roundAtLeast(3) as never, at: "after" } },
          { step_index: 1, identity: "useSkill#1001", milestone: { when: roundAtLeast(3) as never, at: "before" } },
        ],
      }),
    )
    probe.choose(digestOf(3, [SKILL(1000)]), contextOf(() => stateOf(3)))
    expect(probe.completedSteps).toEqual([0, 1])
  })

  it("at=\"after\" 的后续步不在同一 ordinal 连推（需下一个决策点）", () => {
    const probe = new ChainProbePolicy(
      new RecordingPolicy(),
      specOf({
        steps: [
          { step_index: 0, identity: "useSkill#1000", milestone: { when: roundAtLeast(2) as never, at: "after" } },
          { step_index: 1, identity: "useSkill#1001", milestone: { when: roundAtLeast(2) as never, at: "after" } },
        ],
      }),
    )
    probe.choose(digestOf(2, [SKILL(1000)]), contextOf(() => stateOf(2)))
    expect(probe.completedSteps).toEqual([0])
    probe.choose(digestOf(2, [SKILL(1001)]), contextOf(() => stateOf(2)))
    expect(probe.completedSteps).toEqual([0, 1])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 3. horizon 闸
// ─────────────────────────────────────────────────────────────────────────────

describe("horizon 闸（completionWindow 自上一锚点起）", () => {
  it("round − startRound > window ⇒ 停止检测并计数", () => {
    let round = 1
    const probe = new ChainProbePolicy(
      new RecordingPolicy(),
      // 里程碑 round>=5：出闸前都不可能成立，故 completed 只在"是否检测"上体现
      specOf({
        completionWindow: 2,
        startRound: 1,
        steps: [{ step_index: 0, identity: "useSkill#1000", milestone: { when: roundAtLeast(5) as never, at: "after" } }],
      }),
    )
    probe.choose(digestOf(round, [SKILL(1000)]), contextOf(() => stateOf(round)))
    round = 3 // 3 − 1 = 2 ≤ 2 ⇒ 仍在 horizon 内（状态不满足）
    probe.choose(digestOf(round, [SKILL(1000, "b")]), contextOf(() => stateOf(round)))
    expect(probe.completedSteps).toEqual([])
    round = 4 // 4 − 1 = 3 > 2 ⇒ 出闸
    probe.choose(digestOf(round, [SKILL(1000, "c")]), contextOf(() => stateOf(round)))
    expect(probe.diagnostics.horizon_exceeded).toBe(1)
    round = 5 // 状态满足但已出闸 ⇒ 不检测（horizon 闸是硬闸）
    probe.choose(digestOf(round, [SKILL(1000, "d")]), contextOf(() => stateOf(round)))
    expect(probe.completedSteps).toEqual([])
    expect(probe.diagnostics.horizon_exceeded).toBe(1)
    round = 9
    probe.choose(digestOf(round, [SKILL(1000, "e")]), contextOf(() => stateOf(round)))
    expect(probe.diagnostics.horizon_exceeded).toBe(1)
  })

  it("horizon 使用 spec.startRound（不是首个 digest.round）", () => {
    // spec.startRound=1，首个 choose 已在 round=4 ⇒ 立即出闸
    const probe = new ChainProbePolicy(new RecordingPolicy(), specOf({ completionWindow: 2, startRound: 1 }))
    probe.choose(digestOf(4, [SKILL(1000)]), contextOf(() => stateOf(4)))
    expect(probe.diagnostics.horizon_exceeded).toBe(1)
    expect(probe.completedSteps).toEqual([])
  })

  it("未给 startRound 时用首个 digest.round 兜底", () => {
    const probe = new ChainProbePolicy(
      new RecordingPolicy(),
      specOf({ completionWindow: 1, startRound: undefined }),
    )
    probe.choose(digestOf(2, [SKILL(1000)]), contextOf(() => stateOf(4)))
    expect(probe.diagnostics.horizon_exceeded).toBe(0)
    probe.choose(digestOf(4, [SKILL(1000, "x")]), contextOf(() => stateOf(4)))
    expect(probe.diagnostics.horizon_exceeded).toBe(1)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 4. 完成态收割
// ─────────────────────────────────────────────────────────────────────────────

describe("完成态收割", () => {
  it("全步完成 ⇒ 收割一次（后续 choose 不重复收割）", () => {
    const probe = new ChainProbePolicy(new RecordingPolicy(), specOf())
    probe.choose(digestOf(2, [SKILL(1000)]), contextOf(() => stateOf(2)))
    expect(probe.harvest).not.toBeNull()
    expect(probe.diagnostics.harvests).toBe(1)
    probe.choose(digestOf(2, [SKILL(1000, "z")]), contextOf(() => stateOf(2)))
    expect(probe.diagnostics.harvests).toBe(1)
  })

  it("completeWhen 成立即收割（即使末步 milestone 未成立）", () => {
    const probe = new ChainProbePolicy(
      new RecordingPolicy(),
      specOf({
        startRound: 2,
        steps: [{ step_index: 0, identity: "useSkill#1000", milestone: { when: roundAtLeast(9) as never, at: "after" } }],
        completeWhen: roundAtLeast(3) as never,
      }),
    )
    probe.choose(digestOf(3, [SKILL(1000)]), contextOf(() => stateOf(3)))
    expect(probe.completedSteps).toEqual([])
    expect(probe.harvest).not.toBeNull()
  })

  it("未完成 ⇒ 不收割（null，不伪造）", () => {
    const probe = new ChainProbePolicy(new RecordingPolicy(), specOf())
    probe.choose(digestOf(1, [SKILL(1000)]), contextOf(() => stateOf(1)))
    expect(probe.harvest).toBeNull()
    expect(probe.diagnostics.harvests).toBe(0)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 5. 单步强制与选择记录
// ─────────────────────────────────────────────────────────────────────────────

describe("单步强制（ordinal 0）与选择记录", () => {
  it("唯一身份命中 ⇒ selectedCandidateId 指向该候选（applied=1）", () => {
    const base = new RecordingPolicy()
    const probe = new ChainProbePolicy(
      base,
      specOf({ force: { identity: "useSkill#14032", atOrdinal: 0 } }),
    )
    const decision = probe.choose(
      digestOf(1, [SKILL(14031, "a"), SKILL(14032, "b")]),
      contextOf(() => stateOf(1)),
    )
    expect(decision.selectedCandidateId).toBe("b")
    expect(probe.diagnostics.forcing).toMatchObject({ applied: 1, total: 1 })
    expect(probe.choiceIdentities).toEqual(["useSkill#14032"])
  })

  it("not_in_candidates ⇒ 回落 π_ref 并计数（诊断随读数）", () => {
    const probe = new ChainProbePolicy(
      new RecordingPolicy(),
      specOf({ force: { identity: "useSkill#9999", atOrdinal: 0 } }),
    )
    probe.choose(digestOf(1, [SKILL(14031, "a")]), contextOf(() => stateOf(1)))
    expect(probe.diagnostics.forcing).toMatchObject({ applied: 0, total: 1 })
    expect(probe.diagnostics.forcing.misses).toEqual({ not_in_candidates: 1 })
  })

  it("弱身份唯一 ⇒ 强制；多候选 ⇒ ambiguous（不猜）", () => {
    const weak = (id: string): FakeCandidate => ({ candidate_id: id, action_case: "switchActive" })
    const unique = new ChainProbePolicy(
      new RecordingPolicy(),
      specOf({ force: { identity: "switchActive", atOrdinal: 0 } }),
    )
    unique.choose(digestOf(1, [weak("s1")]), contextOf(() => stateOf(1)))
    expect(unique.diagnostics.forcing.applied).toBe(1)
    const ambiguous = new ChainProbePolicy(
      new RecordingPolicy(),
      specOf({ force: { identity: "switchActive", atOrdinal: 0 } }),
    )
    ambiguous.choose(digestOf(1, [weak("s1"), weak("s2")]), contextOf(() => stateOf(1)))
    expect(ambiguous.diagnostics.forcing.misses).toEqual({ ambiguous: 1 })
  })

  it("强制只在指定 ordinal 生效", () => {
    const probe = new ChainProbePolicy(
      new RecordingPolicy(),
      specOf({ force: { identity: "useSkill#14032", atOrdinal: 1 } }),
    )
    const first = probe.choose(digestOf(1, [SKILL(14031, "a"), SKILL(14032, "b")]), contextOf(() => stateOf(1)))
    expect(first.selectedCandidateId).toBe("a")
    expect(probe.diagnostics.forcing.total).toBe(0)
    const second = probe.choose(digestOf(1, [SKILL(14031, "a"), SKILL(14032, "b")]), contextOf(() => stateOf(1)))
    expect(second.selectedCandidateId).toBe("b")
    expect(probe.diagnostics.forcing.total).toBe(1)
  })

  it("invalidity 候选不参与强制（isForcibleCandidate 腿）", () => {
    const probe = new ChainProbePolicy(
      new RecordingPolicy(),
      specOf({ force: { identity: "useSkill#14032", atOrdinal: 0 } }),
    )
    const digest = {
      ...digestOf(1, [SKILL(14031, "a")]),
      candidate_actions: [
        { candidate_id: "x", action_case: "useSkill", skill_definition_id: 14032, notes: ["validity=DISABLED"] },
        { candidate_id: "a", action_case: "useSkill", skill_definition_id: 14031, notes: ["validity=VALID"] },
      ],
    } as unknown as PolicyTurnDigest
    probe.choose(digest, contextOf(() => stateOf(1)))
    expect(probe.diagnostics.forcing.misses).toEqual({ not_in_candidates: 1 })
  })

  it("逐 ordinal 记录候选身份表（不可分辨记空串）", () => {
    const probe = new ChainProbePolicy(new RecordingPolicy(), specOf())
    probe.choose(
      digestOf(1, [SKILL(14031, "a"), { candidate_id: "sw", action_case: "switchActive" }]),
      contextOf(() => stateOf(1)),
    )
    expect(probe.ordinalCandidates).toEqual([["useSkill#14031", ""]])
  })

  it("declareEnd 唯一身份可强制", () => {
    const probe = new ChainProbePolicy(
      new RecordingPolicy(),
      specOf({ force: { identity: "declareEnd", atOrdinal: 0 } }),
    )
    probe.choose(
      digestOf(1, [{ candidate_id: "e", action_case: "declareEnd", notes: ["validity=VALID"] } as never]),
      contextOf(() => stateOf(1)),
    )
    expect(probe.diagnostics.forcing.applied).toBe(1)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 6. CI 工具
// ─────────────────────────────────────────────────────────────────────────────

describe("effectiveBatchSize / smoothedBatchBootstrapCi / pairedDiffCi95", () => {
  it("配置 batch 大于 K ⇒ 回落逐种子（避免 CI 恒零宽）", () => {
    expect(effectiveBatchSize(4, 16)).toBe(1)
    expect(effectiveBatchSize(16, 16)).toBe(16)
    expect(effectiveBatchSize(64, 16)).toBe(16)
    expect(effectiveBatchSize(4, 0)).toBe(1)
  })

  it("平滑 bootstrap：全 0 全 1 退化但不越界；混合给出有宽 CI", () => {
    expect(smoothedBatchBootstrapCi([], 1)).toEqual([0, 0])
    const allOne = smoothedBatchBootstrapCi([1, 1, 1, 1], 1, 0)
    expect(allOne).toEqual([1, 1])
    const allZero = smoothedBatchBootstrapCi([0, 0, 0, 0], 1, 0)
    expect(allZero).toEqual([0, 0])
    const mixed = smoothedBatchBootstrapCi([1, 1, 0, 0, 1, 0, 1, 1, 0, 1], 1, 0.5, { iterations: 200, seedKey: "t" })
    expect(mixed[0]).toBeLessThan(0.5)
    expect(mixed[1]).toBeGreaterThan(0.5)
    expect(mixed[0]).toBeGreaterThanOrEqual(0)
    expect(mixed[1]).toBeLessThanOrEqual(1)
  })

  it("迭代数非法 ⇒ 抛错", () => {
    expect(() => smoothedBatchBootstrapCi([1], 1, 0.5, { iterations: 0 })).toThrow()
  })

  it("配对差分 CI：常数差分 ⇒ 零宽；空 ⇒ [0,0]；含负值不爆", () => {
    expect(pairedDiffCi95([], { iterations: 10 })).toEqual([0, 0])
    expect(pairedDiffCi95([0.25, 0.25, 0.25], { iterations: 50 })).toEqual([0.25, 0.25])
    const ci = pairedDiffCi95([1, -1, 1, -1], { iterations: 200 })
    expect(ci[0]).toBeLessThan(0)
    expect(ci[1]).toBeGreaterThan(0)
  })
})
