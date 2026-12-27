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
 * BaselinePolicy 的随机源契约：显式 seed 必须确定；未显式 seed 保持旧
 * `Math.random` 行为（非复现模式，不在本测试的断言范围内）。
 *
 * 覆盖：
 * - `temperatureSample` 同 `policySeed` ⇒ 同抽样序列；
 * - 缺 `candidate_id` 的兜底 id 同 `policySeed` ⇒ 同 id 序列；
 * - `PolicyPlayerIO.seedDerivation` 按本侧注入 `policy` 种子，并给支持搜索的
 *   策略注入 `search` 种子；显式 `policySeed` / `searchSeed` 优先。
 */

import { describe, expect, it } from "vitest"
import { deriveGameSeeds } from "@gi-tcg/core"
import { DiceType } from "@gi-tcg/typings"
import {
  BaselinePolicy,
  buildCostMapFromCandidate,
  computeDiceQualityMetrics,
  hasPayableDiceCost,
} from "./baseline-policy.js"
import type { ObservationV1 } from "@gi-tcg/ml/contracts"
import { PolicyPlayerIO, type PolicyLike } from "../io/policy-player-io.js"
import { mulberry32 } from "../io/random-player-io.js"
import type {
  PolicyCandidateAction,
  PolicyTurnDigest,
  RankedPolicyCandidate,
} from "./types.js"

class ProbePolicy extends BaselinePolicy {
  sample(ranked: RankedPolicyCandidate[]): RankedPolicyCandidate | undefined {
    return this.temperatureSample(ranked)
  }

  rank(candidate: PolicyCandidateAction): RankedPolicyCandidate {
    const digest: PolicyTurnDigest = {
      round: 1,
      turn: 0,
      self_summary: {},
      opponent_summary: {},
      resource_summary: {},
      candidate_actions: [candidate],
    }
    return this.rankCandidate(digest, candidate)
  }

  nextRandom(): number {
    return this.random()
  }
}

function ranked(candidateId: string, finalScore: number): RankedPolicyCandidate {
  return {
    candidateId,
    actionCase: "declareEnd",
    heuristicScore: finalScore,
    finalScore,
    reasons: [],
    candidate: { action_case: "declareEnd" },
  }
}

const CANDIDATES = [ranked("a", 1), ranked("b", 1), ranked("c", 0.5)]

function sampleSequence(policy: ProbePolicy, count = 24): string[] {
  return Array.from({ length: count }, () => policy.sample(CANDIDATES)?.candidateId ?? "")
}

describe("BaselinePolicy 确定性随机源", () => {
  it("同 policySeed ⇒ 同 temperature 抽样序列", () => {
    const a = new ProbePolicy({ temperature: 10, policySeed: 12345 })
    const b = new ProbePolicy({ temperature: 10, policySeed: 12345 })
    const seqA = sampleSequence(a)
    expect(seqA).toEqual(sampleSequence(b))
    expect(new Set(seqA).size).toBeGreaterThan(1)
  })

  it("不同 policySeed ⇒ 抽样序列分离", () => {
    const seqA = sampleSequence(new ProbePolicy({ temperature: 10, policySeed: 1 }))
    const seqB = sampleSequence(new ProbePolicy({ temperature: 10, policySeed: 2 }))
    expect(seqA).not.toEqual(seqB)
  })

  it("显式 rng 优先，且同 rng 状态 ⇒ 同输出", () => {
    const a = new ProbePolicy({ temperature: 10, rng: mulberry32(9) })
    const b = new ProbePolicy({ temperature: 10, rng: mulberry32(9) })
    expect(sampleSequence(a)).toEqual(sampleSequence(b))
  })

  it("缺 candidate_id 的兜底 id 同 policySeed ⇒ 同序列", () => {
    const a = new ProbePolicy({ policySeed: 77 })
    const b = new ProbePolicy({ policySeed: 77 })
    const seqA = Array.from({ length: 8 }, () => a.rank({ action_case: "declareEnd" }).candidateId)
    const seqB = Array.from({ length: 8 }, () => b.rank({ action_case: "declareEnd" }).candidateId)
    expect(seqA).toEqual(seqB)
    expect(seqA.every((id) => id.startsWith("candidate_"))).toBe(true)
  })

  it("setPolicySeed 重新播种后可复现", () => {
    const policy = new ProbePolicy({ policySeed: 1 })
    policy.setPolicySeed(99)
    const first = sampleSequence(policy)
    policy.setPolicySeed(99)
    expect(sampleSequence(policy)).toEqual(first)
  })
})

describe("PolicyPlayerIO 种子注入", () => {
  it("seedDerivation ⇒ 本侧 policy 种子 + search 种子", () => {
    const derivation = deriveGameSeeds(20261104)
    const calls: { policy?: number; search?: number } = {}
    const fakePolicy = {
      choose: () => ({ selectedCandidateId: null, ranked: [] }),
      setPolicySeed: (seed: number) => { calls.policy = seed },
      setSearchSeed: (seed: number) => { calls.search = seed },
    } as unknown as PolicyLike
    new PolicyPlayerIO({ side: 1, policy: fakePolicy, seedDerivation: derivation })
    expect(calls.policy).toBe(derivation.seeds.policy[1])
    expect(calls.search).toBe(derivation.seeds.search)
  })

  it("seedDerivation ⇒ BaselinePolicy 的实际随机流与本侧派生种子一致", () => {
    const derivation = deriveGameSeeds(31415)
    const policy = new ProbePolicy()
    new PolicyPlayerIO({ side: 0, policy, seedDerivation: derivation })
    const expected = mulberry32(derivation.seeds.policy[0])
    expect(policy.nextRandom()).toBe(expected())
  })

  it("显式 policySeed / searchSeed 优先于派生清单", () => {
    const derivation = deriveGameSeeds(1)
    const calls: { policy?: number; search?: number } = {}
    const fakePolicy = {
      choose: () => ({ selectedCandidateId: null, ranked: [] }),
      setPolicySeed: (seed: number) => { calls.policy = seed },
      setSearchSeed: (seed: number) => { calls.search = seed },
    } as unknown as PolicyLike
    new PolicyPlayerIO({
      side: 0,
      policy: fakePolicy,
      seedDerivation: derivation,
      policySeed: 42,
      searchSeed: 43,
    })
    expect(calls.policy).toBe(42)
    expect(calls.search).toBe(43)
  })

  it("未实现 setter 的旧策略保持原样（不抛错、不注入）", () => {
    const fakePolicy = {
      choose: () => ({ selectedCandidateId: null, ranked: [] }),
    } as unknown as PolicyLike
    expect(() => new PolicyPlayerIO({
      side: 0,
      policy: fakePolicy,
      seedDerivation: deriveGameSeeds(2),
    })).not.toThrow()
  })
})

describe("P1-1：computeDiceQualityMetrics / buildCostMapFromCandidate / hasPayableDiceCost", () => {
  it("buildCostMapFromCandidate 累加同类型费用并跳过 ENERGY/LEGEND", () => {
    const cost = buildCostMapFromCandidate({
      action_case: "useSkill",
      required_cost: [
        { type: DiceType.Pyro, count: 1 },
        { type: DiceType.Pyro, count: 2 },
        { type: DiceType.Void, count: 1 },
        { type: DiceType.Energy, count: 2 },
        { type: DiceType.Legend, count: 1 },
      ],
    })
    expect(cost.get(DiceType.Pyro)).toBe(3)
    expect(cost.get(DiceType.Void)).toBe(1)
    expect(cost.has(DiceType.Energy)).toBe(false)
    expect(cost.has(DiceType.Legend)).toBe(false)
  })

  it("hasPayableDiceCost 正确处理 VOID、ALIGNED 与万能骰", () => {
    // [3, 3, 3] pays 1 PYRO (3) + 2 VOID (0)
    const cost = new Map<number, number>([
      [DiceType.Pyro, 1],
      [DiceType.Void, 2],
    ])
    expect(hasPayableDiceCost(cost, [DiceType.Pyro, DiceType.Pyro, DiceType.Pyro])).toBe(true)
    expect(hasPayableDiceCost(cost, [DiceType.Pyro, DiceType.Hydro])).toBe(false)

    // ALIGNED (8) = 3 requires 3 matching color + omni
    const aligned = new Map<number, number>([[DiceType.Aligned, 3]])
    expect(hasPayableDiceCost(aligned, [DiceType.Cryo, DiceType.Cryo, DiceType.Omni])).toBe(true)
    expect(hasPayableDiceCost(aligned, [DiceType.Cryo, DiceType.Hydro, DiceType.Pyro])).toBe(false)
  })

  it("computeDiceQualityMetrics 在 8 枚万能骰下 deficit 为 0", () => {
    const digest: PolicyTurnDigest = {
      round: 1,
      turn: 0,
      self_summary: {},
      opponent_summary: {},
      resource_summary: {
        dice_count: 8,
        omni_count: 8,
        dice_values: Array(8).fill(DiceType.Omni),
      },
      candidate_actions: [
        {
          action_case: "useSkill",
          is_valid: true,
          required_cost: [
            { type: DiceType.Pyro, count: 3 },
            { type: DiceType.Void, count: 2 },
            { type: DiceType.Energy, count: 2 },
          ],
        },
      ],
    }
    const metrics = computeDiceQualityMetrics(digest)
    expect(metrics.deficitByElement).toEqual({})
    expect(metrics.qualityScore).toBe(1)
  })
})

describe("Wave 2A：heuristicsVersion v1 零漂移与 v2 激活", () => {
  const baseObservation = {
    point: { round_number: 3, action_count_in_round: 0 },
    self: {
      characters: [
        { definition_id: 1101, alive: true, is_active: true, health: 4, max_health: 10, energy: 2, max_energy: 2, aura: 2 },
      ],
      dice: { total_count: 8, counts_by_type: { 1: 1, 8: 0 } },
      supports: [],
    },
    opponent: {
      characters: [
        { definition_id: 1301, alive: true, is_active: true, health: 10, max_health: 10, energy: 0, max_energy: 3, aura: 2 },
      ],
    },
    derived: {
      opp_damage_capacity_now: 6,
      self_reaction_ready_score: 0,
    },
  } as unknown as ObservationV1

  const makeDigest = (maxEnergy: number, energy: number, candidate: PolicyCandidateAction): PolicyTurnDigest => ({
    round: 3,
    turn: 0,
    self_summary: {
      active_character_id: 1,
      characters: [
        { id: 1, definition_id: 1101, hp: 4, max_hp: 10, energy, max_energy: maxEnergy, alive: true },
      ],
    },
    opponent_summary: {
      active_character_id: 2,
      characters: [
        { id: 2, definition_id: 1301, hp: 10, max_hp: 10, alive: true },
      ],
    },
    resource_summary: { dice_count: 8, omni_count: 0 },
    candidate_actions: [candidate],
  })

  it("默认 v1 保持 core_collapse_risk、burst_window_miss(non-burst useSkill) 未激活，且 max_energy=0 触发旧 burst_ready", () => {
    const v1 = new BaselinePolicy()
    const skillDecision = v1.choose(
      makeDigest(2, 2, { candidate_id: "s1", action_case: "useSkill", tags: ["skill_type:elemental"] }),
      {
        observation: baseObservation,
        turnPlan: {
          plannedActionSequence: ["useSkill"],
          planKind: "burst_convert",
          diceRequirements: new Map(),
          protectedCharacterIds: [],
          hasBurstWindow: true,
          hasReactionWindow: false,
        },
      },
    )
    const skillReasons = skillDecision.ranked[0]?.reasons ?? []
    expect(skillReasons.some((r) => r.startsWith("core_collapse_risk="))).toBe(false)
    expect(skillReasons.some((r) => r.startsWith("burst_window_miss="))).toBe(false)

    const endDecision = v1.choose(
      makeDigest(0, 0, { candidate_id: "end", action_case: "declareEnd" }),
    )
    expect(endDecision.ranked[0]?.reasons).toContain("burst_ready=+1.50")
  })

  it("v2 启用 roleMap core tier、修复 burst_window_miss 与 declareEnd max_energy=0 守卫", () => {
    const v2 = new BaselinePolicy({
      heuristicsVersion: "v2",
      roleMap: { 1101: "core" },
    })
    const skillDecision = v2.choose(
      makeDigest(2, 2, { candidate_id: "s1", action_case: "useSkill", tags: ["skill_type:elemental"] }),
      {
        observation: baseObservation,
        turnPlan: {
          plannedActionSequence: ["useSkill"],
          planKind: "burst_convert",
          diceRequirements: new Map(),
          protectedCharacterIds: [],
          hasBurstWindow: true,
          hasReactionWindow: false,
        },
      },
    )
    const skillReasons = skillDecision.ranked[0]?.reasons ?? []
    expect(skillReasons).toContain("core_collapse_risk=-0.80")
    expect(skillReasons).toContain("burst_window_miss=-1.00")

    const burstDecision = v2.choose(
      makeDigest(2, 2, { candidate_id: "b1", action_case: "useSkill", tags: ["skill_type:burst"] }),
      {
        observation: baseObservation,
        turnPlan: {
          plannedActionSequence: ["useSkill"],
          planKind: "burst_convert",
          diceRequirements: new Map(),
          protectedCharacterIds: [],
          hasBurstWindow: true,
          hasReactionWindow: false,
        },
      },
    )
    expect(burstDecision.ranked[0]?.reasons.some((r) => r.startsWith("burst_window_miss="))).toBe(false)

    const endDecision = v2.choose(
      makeDigest(0, 0, { candidate_id: "end", action_case: "declareEnd" }),
    )
    expect(endDecision.ranked[0]?.reasons.some((r) => r.startsWith("burst_ready="))).toBe(false)
  })
})
