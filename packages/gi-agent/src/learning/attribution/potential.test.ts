// Copyright (C) 2026 Meowrium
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
  CURRENT_VERSION,
  Game,
  StateSymbol,
  deriveGameSeeds,
  type DeckConfig,
  type GameState,
} from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { BaselinePolicy } from "../../runtime/policy/baseline-policy.js"
import {
  RANDOM_MODULUS,
  batchWinRatesOf,
  bootstrapCi,
  bootstrapCi95,
  chunkIntoBatches,
  deriveRolloutSeed,
  deriveSeedSet,
  estimatePotential,
  estimatePotentialAdaptive,
  estimatePotentialDetailed,
  fnv1a32,
  injectRandomSeed,
  outcomeScore,
  quantileSorted,
} from "./potential.js"
import type { PotentialEstimateV1 } from "./types.js"

// ─────────────────────────────────────────────────────────────────────────────
// 种子派生
// ─────────────────────────────────────────────────────────────────────────────

describe("种子派生确定性", () => {
  it("同 (seedSet, index) 恒得同一种子", () => {
    for (let i = 0; i < 64; i++) {
      expect(deriveRolloutSeed("alpha", i)).toBe(deriveRolloutSeed("alpha", i))
      expect(deriveRolloutSeed("alpha", i)).toBe(deriveSeedSet("alpha", i + 1)[i])
    }
  })

  it("整段种子序列逐元素确定（同输入 ⇒ 同序列）", () => {
    const a = deriveSeedSet("paired-x", 128)
    const b = deriveSeedSet("paired-x", 128)
    expect(a).toEqual(b)
    expect(a).toHaveLength(128)
  })

  it("不同 seed set / 不同 index 派生不同种子", () => {
    expect(deriveSeedSet("alpha", 64)).not.toEqual(deriveSeedSet("beta", 64))
    const seq = deriveSeedSet("alpha", 1000)
    // 1000 个种子内不应出现碰撞（minstd 全周期 + 散列混合）
    expect(new Set(seq).size).toBe(seq.length)
  })

  it("种子落在 [1, RANDOM_MODULUS-1]（排除 LCG 吸收态 0）", () => {
    const seq = deriveSeedSet("range-check", 512)
    for (const s of seq) {
      expect(Number.isInteger(s)).toBe(true)
      expect(s).toBeGreaterThanOrEqual(1)
      expect(s).toBeLessThanOrEqual(RANDOM_MODULUS - 1)
    }
  })

  it("fnv1a32 稳定且区分输入", () => {
    expect(fnv1a32("")).toBe(0x811c9dc5)
    expect(fnv1a32("a")).toBe(fnv1a32("a"))
    expect(fnv1a32("a")).not.toBe(fnv1a32("b"))
  })

  it("index 非法时抛出", () => {
    expect(() => deriveRolloutSeed("alpha", -1)).toThrow()
    expect(() => deriveRolloutSeed("alpha", 1.5)).toThrow()
    expect(() => deriveSeedSet("alpha", -1)).toThrow()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 种子注入
// ─────────────────────────────────────────────────────────────────────────────

const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

function realDecks(rawSeed: number): readonly [DeckConfig, DeckConfig] {
  const { seeds } = deriveGameSeeds(rawSeed)
  return [
    { ...(DEFAULT_ASSETS_MANAGER.decode(DECK0) as DeckConfig), shuffleSeed: seeds.shuffle[0] },
    { ...(DEFAULT_ASSETS_MANAGER.decode(DECK1) as DeckConfig), shuffleSeed: seeds.shuffle[1] },
  ]
}

/** 只用于「不真跑」的纯逻辑测试：造一个合法局面即可。 */
function tinyState(seed: number): GameState {
  const data = getData(CURRENT_VERSION)
  return Game.createInitialState({
    data,
    decks: realDecks(seed),
    randomSeed: deriveGameSeeds(seed).seeds.dice,
  })
}

describe("injectRandomSeed", () => {
  const base = tinyState(123456)

  it("只改 iterators.random，保留 brand / id / 其余结构", () => {
    const injected = injectRandomSeed(base, 987654321)
    expect((injected as { [StateSymbol]: unknown })[StateSymbol]).toBe("game")
    expect(injected.iterators.random).toBe(987654321)
    expect(injected.iterators.id).toBe(base.iterators.id)
    expect(injected.players).toBe(base.players)
    expect(injected.phase).toBe(base.phase)
  })

  it("不改动原局面（不可变）", () => {
    const before = base.iterators.random
    const injected = injectRandomSeed(base, 42)
    expect(base.iterators.random).toBe(before)
    expect(injected.iterators.random).toBe(42)
    expect(injected).not.toBe(base)
  })

  it("改造后的局面被 new Game() 接受", () => {
    expect(() => new Game(injectRandomSeed(base, 7))).not.toThrow()
  })

  it("非法种子抛出（0 是 LCG 吸收态）", () => {
    expect(() => injectRandomSeed(base, 0)).toThrow()
    expect(() => injectRandomSeed(base, RANDOM_MODULUS)).toThrow()
    expect(() => injectRandomSeed(base, -1)).toThrow()
    expect(() => injectRandomSeed(base, 1.5)).toThrow()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// bootstrap 工具
// ─────────────────────────────────────────────────────────────────────────────

describe("chunkIntoBatches", () => {
  it("按 batch 大小切分，尾部保留余数", () => {
    expect(chunkIntoBatches([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]])
    expect(chunkIntoBatches([], 4)).toEqual([])
    expect(chunkIntoBatches([1, 2, 3], 8)).toEqual([[1, 2, 3]])
  })

  it("batch 大小非法时抛出", () => {
    expect(() => chunkIntoBatches([1], 0)).toThrow()
    expect(() => chunkIntoBatches([1], -2)).toThrow()
  })
})

describe("quantileSorted", () => {
  it("端点与中位插值正确", () => {
    expect(quantileSorted([0, 1, 2, 3, 4], 0)).toBe(0)
    expect(quantileSorted([0, 1, 2, 3, 4], 1)).toBe(4)
    expect(quantileSorted([0, 1, 2, 3, 4], 0.5)).toBe(2)
    expect(quantileSorted([0, 1], 0.5)).toBeCloseTo(0.5, 12)
    expect(quantileSorted([7], 0.3)).toBe(7)
  })
})

describe("bootstrapCi / bootstrapCi95 形状", () => {
  it("全胜/全负批次 ⇒ 退化到端点", () => {
    expect(bootstrapCi95([1, 1, 1, 1])).toEqual([1, 1])
    expect(bootstrapCi95([0, 0, 0, 0])).toEqual([0, 0])
  })

  it("单 batch ⇒ 等于该 batch 胜率（退化区间）", () => {
    expect(bootstrapCi95([0.375])).toEqual([0.375, 0.375])
  })

  it("混合批次 ⇒ CI 包住均值且在 [0,1] 内，且 lower ≤ upper", () => {
    const rates = [0, 0.25, 0.5, 0.75, 1, 0.5, 0.25, 0.5]
    const mean = rates.reduce((a, b) => a + b, 0) / rates.length
    const [lo, hi] = bootstrapCi95(rates, { iterations: 2000 })
    expect(lo).toBeLessThanOrEqual(mean + 1e-9)
    expect(hi).toBeGreaterThanOrEqual(mean - 1e-9)
    expect(lo).toBeGreaterThanOrEqual(0)
    expect(hi).toBeLessThanOrEqual(1)
    expect(lo).toBeLessThanOrEqual(hi)
    expect(hi - lo).toBeGreaterThan(0)
  })

  it("确定性：同 seedKey 同迭代次数 ⇒ 同 CI", () => {
    const rates = [0.1, 0.9, 0.4, 0.6]
    const a = bootstrapCi95(rates, { iterations: 1500, seedKey: "k" })
    const b = bootstrapCi95(rates, { iterations: 1500, seedKey: "k" })
    expect(a).toEqual(b)
  })

  it("空输入 ⇒ [0,0]；非法迭代次数抛出", () => {
    expect(bootstrapCi95([])).toEqual([0, 0])
    expect(() => bootstrapCi([0.5], { iterations: 0 })).toThrow()
  })
})

describe("outcomeScore / batchWinRatesOf", () => {
  it("视角换算 + 平局 0.5", () => {
    expect(outcomeScore(0, 0)).toBe(1)
    expect(outcomeScore(1, 0)).toBe(0)
    expect(outcomeScore(null, 0)).toBe(0.5)
    expect(outcomeScore(1, 1)).toBe(1)
    expect(outcomeScore(null, 1)).toBe(0.5)
  })

  it("batch 胜率 = 批内均值", () => {
    expect(batchWinRatesOf([1, 0, 1, 0, 1], 2)).toEqual([0.5, 0.5, 1])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// estimatePotential（stub runner：纯逻辑 / 配对一致性）
// ─────────────────────────────────────────────────────────────────────────────

interface StubCall {
  stateLabel: string
  seed: number
}

function stubRunner(
  calls: StubCall[],
  stateLabel: string,
  winnerOf: (seed: number) => 0 | 1 | null,
) {
  return async (_state: GameState, seed: number): Promise<0 | 1 | null> => {
    calls.push({ stateLabel, seed })
    return winnerOf(seed)
  }
}

const CONTRACT_KEYS = [
  "ci95",
  "draws",
  "losses",
  "paired_seed_set",
  "perspective",
  "ref_policy",
  "rollouts",
  "schema_version",
  "state_ref",
  "win_rate",
  "wins",
].sort()

describe("estimatePotential 契约与统计", () => {
  it("返回严格的 PotentialEstimateV1 形状（不多不少）", async () => {
    const calls: StubCall[] = []
    const result = await estimatePotential(tinyState(1), {
      perspective: 1,
      rollouts: 16,
      pairedSeedSet: "shape",
      batchSize: 8,
      stateRef: "dir#7",
      refPolicyId: "baseline-policy",
      rolloutRunner: stubRunner(calls, "s", (seed) => (seed % 2 === 0 ? 1 : 0)),
    })
    const typed: PotentialEstimateV1 = result
    expect(Object.keys(result).sort()).toEqual(CONTRACT_KEYS)
    expect(typed.schema_version).toBe("potential.v1")
    expect(typed.state_ref).toBe("dir#7")
    expect(typed.perspective).toBe(1)
    expect(typed.ref_policy).toBe("baseline-policy")
    expect(typed.rollouts).toBe(16)
    expect(typed.paired_seed_set).toBe("shape")
    expect(calls).toHaveLength(16)
    expect(typed.wins + typed.losses + typed.draws).toBe(16)
    expect(typed.win_rate).toBeGreaterThanOrEqual(0)
    expect(typed.win_rate).toBeLessThanOrEqual(1)
    expect(typed.ci95).toHaveLength(2)
    expect(typed.ci95[0]).toBeLessThanOrEqual(typed.ci95[1])
  })

  it("rollout 收到的种子序列 == deriveSeedSet(pairedSeedSet, K)", async () => {
    const calls: StubCall[] = []
    await estimatePotential(tinyState(2), {
      rollouts: 24,
      pairedSeedSet: "seed-seq",
      batchSize: 8,
      rolloutRunner: stubRunner(calls, "s", () => 0),
    })
    expect(calls.map((c) => c.seed)).toEqual(deriveSeedSet("seed-seq", 24))
  })

  it("配对一致性：不同局面 + 同一 pairedSeedSet ⇒ 逐下标同种子", async () => {
    const callsA: StubCall[] = []
    const callsB: StubCall[] = []
    const opts = {
      rollouts: 12,
      pairedSeedSet: "paired-1",
      batchSize: 4,
    } as const
    await estimatePotential(tinyState(11), {
      ...opts,
      rolloutRunner: stubRunner(callsA, "A", () => 0),
    })
    await estimatePotential(tinyState(22), {
      ...opts,
      rolloutRunner: stubRunner(callsB, "B", () => 1),
    })
    expect(callsA.map((c) => c.seed)).toEqual(callsB.map((c) => c.seed))
    // 不同 seed set ⇒ 种子序列不同
    const callsC: StubCall[] = []
    await estimatePotential(tinyState(11), {
      ...opts,
      pairedSeedSet: "paired-2",
      rolloutRunner: stubRunner(callsC, "C", () => 0),
    })
    expect(callsC.map((c) => c.seed)).not.toEqual(callsA.map((c) => c.seed))
  })

  it("胜负平计账与视角换算（含平局 0.5）", async () => {
    const calls: StubCall[] = []
    const seeds = deriveSeedSet("tally", 6)
    // 种子按序给：0 胜 / 1 胜 / null / 0 胜 / 1 胜 / null
    const scripted: (0 | 1 | null)[] = [0, 1, null, 0, 1, null]
    const winnerBySeed = new Map(seeds.map((s, i) => [s, scripted[i]!]))
    const result = await estimatePotential(tinyState(3), {
      perspective: 0,
      rollouts: 6,
      pairedSeedSet: "tally",
      batchSize: 3,
      rolloutRunner: async (_state, seed) => {
        calls.push({ stateLabel: "s", seed })
        return winnerBySeed.get(seed)!
      },
    })
    expect(result.wins).toBe(2)
    expect(result.losses).toBe(2)
    expect(result.draws).toBe(2)
    expect(result.win_rate).toBeCloseTo((2 + 0.5 * 2) / 6, 12)

    const fromSide1 = await estimatePotential(tinyState(3), {
      perspective: 1,
      rollouts: 6,
      pairedSeedSet: "tally",
      batchSize: 3,
      rolloutRunner: async (_state, seed) => winnerBySeed.get(seed)!,
    })
    expect(fromSide1.wins).toBe(2)
    expect(fromSide1.losses).toBe(2)
    expect(fromSide1.draws).toBe(2)
    expect(fromSide1.win_rate).toBeCloseTo(0.5, 12)
  })

  it("rollouts 非法时抛出", async () => {
    await expect(estimatePotential(tinyState(4), { rollouts: 0 })).rejects.toThrow()
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 真实对局 smoke（4 rollouts）
// ─────────────────────────────────────────────────────────────────────────────

describe("真实引擎续打 smoke", () => {
  it(
    "从初始局面续打 4 局（同种子可复现）",
    async () => {
      const data = getData(CURRENT_VERSION)
      const state = Game.createInitialState({ data, decks: realDecks(10), randomSeed: 999 })

      const run = (rollouts: number) =>
        estimatePotential(state, {
          perspective: 0,
          rollouts,
          pairedSeedSet: "smoke-set",
          batchSize: 2,
          bootstrapIterations: 500,
          timeoutMs: 60_000,
          createRefPolicy: () => new BaselinePolicy(),
          stateRef: "smoke#0",
        })

      const first = await run(4)
      expect(first.rollouts).toBe(4)
      expect(first.wins + first.losses + first.draws).toBe(4)
      expect(first.win_rate).toBeGreaterThanOrEqual(0)
      expect(first.win_rate).toBeLessThanOrEqual(1)
      expect(first.ci95[0]).toBeLessThanOrEqual(first.ci95[1])
      expect(first.ci95[0]).toBeGreaterThanOrEqual(0)
      expect(first.ci95[1]).toBeLessThanOrEqual(1)

      // 逐下标同种子 ⇒ 结果逐位复现（配对前提）
      const second = await run(4)
      expect(second).toEqual(first)
    },
    300_000,
  )
})

// ─────────────────────────────────────────────────────────────────────────────
// W1.2 自适应 K（序贯抽样）与逐种子明细（stub runner，零引擎开销）
// ─────────────────────────────────────────────────────────────────────────────

/** 逐种子脚本化 runner：把种子映射回下标，再按脚本给 winner。 */
function scriptedRunner(
  calls: StubCall[],
  seedSet: string,
  totalRollouts: number,
  winnerByIndex: (index: number) => 0 | 1 | null,
) {
  const indexBySeed = new Map(
    deriveSeedSet(seedSet, totalRollouts).map((seed, i) => [seed, i]),
  )
  return async (_state: GameState, seed: number): Promise<0 | 1 | null> => {
    calls.push({ stateLabel: "s", seed })
    const index = indexBySeed.get(seed)
    if (index === undefined) throw new Error(`unexpected seed ${seed}`)
    return winnerByIndex(index)
  }
}

describe("estimatePotentialDetailed（逐种子明细 + 增量续估）", () => {
  it("scores 长度 = rollouts，且 estimate 与 estimatePotential 逐字段一致", async () => {
    const calls: StubCall[] = []
    const detailed = await estimatePotentialDetailed(tinyState(7), {
      perspective: 0,
      rollouts: 16,
      pairedSeedSet: "detail-a",
      batchSize: 8,
      bootstrapIterations: 500,
      rolloutRunner: scriptedRunner(calls, "detail-a", 16, (i) => (i < 4 ? 0 : 1)),
    })
    expect(detailed.scores).toHaveLength(16)
    expect(detailed.estimate.win_rate).toBeCloseTo(4 / 16, 12)
    expect(detailed.estimate.wins + detailed.estimate.losses + detailed.estimate.draws).toBe(16)
    const plain = await estimatePotential(tinyState(7), {
      perspective: 0,
      rollouts: 16,
      pairedSeedSet: "detail-a",
      batchSize: 8,
      bootstrapIterations: 500,
      rolloutRunner: scriptedRunner([], "detail-a", 16, (i) => (i < 4 ? 0 : 1)),
    })
    expect(detailed.estimate).toEqual(plain)
  })

  it("priorScores 续估：只补跑缺的种子，前段逐值复用", async () => {
    const firstCalls: StubCall[] = []
    const first = await estimatePotentialDetailed(tinyState(8), {
      rollouts: 8,
      pairedSeedSet: "detail-b",
      batchSize: 4,
      rolloutRunner: scriptedRunner(firstCalls, "detail-b", 32, (i) => (i % 3 === 0 ? 1 : 0)),
    })
    expect(firstCalls).toHaveLength(8)

    const secondCalls: StubCall[] = []
    const second = await estimatePotentialDetailed(tinyState(8), {
      rollouts: 32,
      pairedSeedSet: "detail-b",
      batchSize: 4,
      priorScores: first.scores,
      rolloutRunner: scriptedRunner(secondCalls, "detail-b", 32, (i) => (i % 3 === 0 ? 1 : 0)),
    })
    // 只补跑 index 8..31
    expect(secondCalls).toHaveLength(24)
    expect(secondCalls.map((c) => c.seed)).toEqual(deriveSeedSet("detail-b", 32).slice(8))
    // 前 8 个得分逐值复用（配对语义：下标 i 恒对应同一种子）
    expect(second.scores.slice(0, 8)).toEqual(first.scores)
    expect(second.scores).toHaveLength(32)

    // 与一次性 K=32 逐字段一致 ⇒ 增量续估不改变读数
    const oneShot = await estimatePotentialDetailed(tinyState(8), {
      rollouts: 32,
      pairedSeedSet: "detail-b",
      batchSize: 4,
      rolloutRunner: scriptedRunner([], "detail-b", 32, (i) => (i % 3 === 0 ? 1 : 0)),
    })
    expect(second.estimate).toEqual(oneShot.estimate)
    expect(second.scores).toEqual(oneShot.scores)
  })

  it("priorScores 长度超过 rollouts ⇒ 抛错", async () => {
    await expect(
      estimatePotentialDetailed(tinyState(9), {
        rollouts: 4,
        pairedSeedSet: "detail-c",
        priorScores: [1, 1, 1, 1, 1],
        rolloutRunner: async () => 0,
      }),
    ).rejects.toThrow()
  })
})

describe("estimatePotentialAdaptive（W1.2 序贯抽样）", () => {
  it("提前收敛点：K=16 的 CI 半宽 ≤ τ ⇒ 只花 16 局（省 ~75% 相对固定 K=64）", async () => {
    const calls: StubCall[] = []
    const result = await estimatePotentialAdaptive(tinyState(11), {
      perspective: 0,
      pairedSeedSet: "adapt-flat",
      batchSize: 8,
      minRollouts: 16,
      maxRollouts: 64,
      tau: 0.05,
      rolloutRunner: scriptedRunner(calls, "adapt-flat", 64, () => 1),
    })
    expect(result.stop_reason).toBe("tau-met")
    expect(result.estimate.rollouts).toBe(16)
    expect(result.stages.map((s) => s.rollouts)).toEqual([16])
    expect(result.stages[0]!.ci_half_width).toBeLessThanOrEqual(0.05)
    expect(calls).toHaveLength(16)
    expect(result.scores).toHaveLength(16)
  })

  it("难收敛点：半宽始终 > τ ⇒ 打满上限，且总 rollout 数 = 上限（无重跑）", async () => {
    const calls: StubCall[] = []
    const result = await estimatePotentialAdaptive(tinyState(12), {
      perspective: 0,
      pairedSeedSet: "adapt-swing",
      batchSize: 8,
      minRollouts: 16,
      maxRollouts: 64,
      tau: 0.05,
      // 偶数 batch 全胜、奇数 batch 全负 ⇒ 每个 K 档的 batch 均值都两极分化 ⇒ CI 恒宽
      rolloutRunner: scriptedRunner(
        calls,
        "adapt-swing",
        64,
        (i) => (Math.floor(i / 8) % 2 === 0 ? 0 : 1),
      ),
    })
    expect(result.stop_reason).toBe("max-rollouts")
    expect(result.estimate.rollouts).toBe(64)
    expect(result.stages.map((s) => s.rollouts)).toEqual([16, 32, 64])
    expect(result.stages.map((s) => s.newly_run)).toEqual([16, 16, 32])
    expect(calls).toHaveLength(64)
    // 新增段逐种子不重复，且种子序列与固定 K 一致
    expect(new Set(calls.map((c) => c.seed)).size).toBe(64)
    expect(calls.map((c) => c.seed)).toEqual(deriveSeedSet("adapt-swing", 64))
  })

  it("自适应终值与固定 K 一次估计逐字段一致（同种子配对不变量）", async () => {
    const script = (i: number) => (Math.floor(i / 8) % 2 === 0 ? 0 : 1) as 0 | 1
    const adaptive = await estimatePotentialAdaptive(tinyState(13), {
      pairedSeedSet: "adapt-eq",
      batchSize: 8,
      minRollouts: 16,
      maxRollouts: 64,
      tau: 0.05,
      rolloutRunner: scriptedRunner([], "adapt-eq", 64, script),
    })
    const fixed = await estimatePotential(tinyState(13), {
      rollouts: 64,
      pairedSeedSet: "adapt-eq",
      batchSize: 8,
      rolloutRunner: scriptedRunner([], "adapt-eq", 64, script),
    })
    expect(adaptive.estimate).toEqual(fixed)
  })

  it("K 阶梯：max 非 2 的幂次时补最后一档", async () => {
    const result = await estimatePotentialAdaptive(tinyState(14), {
      pairedSeedSet: "adapt-odd",
      batchSize: 8,
      minRollouts: 16,
      maxRollouts: 40,
      tau: 0.05,
      rolloutRunner: scriptedRunner(
        [],
        "adapt-odd",
        40,
        (i) => (Math.floor(i / 8) % 2 === 0 ? 0 : 1),
      ),
    })
    expect(result.stages.map((s) => s.rollouts)).toEqual([16, 32, 40])
    expect(result.estimate.rollouts).toBe(40)
  })

  it("参数校验：minRollouts/maxRollouts/tau 非法时抛错", async () => {
    await expect(
      estimatePotentialAdaptive(tinyState(15), { minRollouts: 0 }),
    ).rejects.toThrow()
    await expect(
      estimatePotentialAdaptive(tinyState(15), { minRollouts: 32, maxRollouts: 16 }),
    ).rejects.toThrow()
    await expect(
      estimatePotentialAdaptive(tinyState(15), { tau: -1 }),
    ).rejects.toThrow()
  })
})
