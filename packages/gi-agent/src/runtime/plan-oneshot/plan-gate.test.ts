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
 * plan-gate（配对胜率闸纯函数层）单测：逐种子配对估计器（bootstrap CI / 符号检验 /
 * 三区裁决 / 全部守卫与边界）、证据 run 目录推导与断言保卫、版本三档解析、报告装配与渲染。
 *
 * 数据全部手工构造（合成逐种子结果 / 合成 summary），不跑真实对局、不读 output/。
 */

import { describe, expect, it } from "vitest"
import {
  GATE_DEFAULTS,
  assembleGateReport,
  bootstrapClusteredPercentileCiOf,
  bootstrapPercentileCiOf,
  deriveGateEvidence,
  exitCodeOf,
  gateScoreOf,
  judgeGate,
  mergeSideSummaries,
  nextEscalationOf,
  pairedReadingOf,
  renderPlanGateMarkdown,
  runAdaptiveRounds,
  resolveGateVersion,
  roundsReadingOf,
  seedPairOf,
  seedPairsOf,
  sideReadingOf,
  signTestOf,
  type GateEvidenceArtifacts,
  type GatePairedReading,
  type GatePlanRef,
  type GateRoundsReading,
  type GateSeedPairReading,
  type GateSideBatchSummary,
  type GateSideGame,
  type PlanGateParams,
  type PlanGateReport,
} from "./plan-gate.js"

// ── 构造器 ────────────────────────────────────────────────────────────

/**
 * 合成一批逐局记录：`results[i]` = 该 seed 的相对结果
 * `"w"` = 被测计划胜 / `"l"` = 负 / `"d"` = 平局。
 * `planSide` 恒定（配对层要求两侧一致；真实批跑由 alternateFirstPlayer 交替，测试不需要）。
 */
function gamesOf(seedBase: number, results: readonly ("w" | "l" | "d")[], planSide: 0 | 1 = 0, rounds = 6): GateSideGame[] {
  return results.map((r, i) => ({
    seed: seedBase + i,
    planSide,
    winner: r === "d" ? null : r === "w" ? planSide : ((1 - planSide) as 0 | 1),
    rounds,
  }))
}

/** 一批（base 或 revised）的相对结果 → 逐种子配对读数 */
function pairsOf(baseResults: readonly ("w" | "l" | "d")[], revisedResults: readonly ("w" | "l" | "d")[]): GateSeedPairReading[] {
  const out = seedPairsOf(gamesOf(5000, baseResults), gamesOf(5000, revisedResults))
  expect(out.errors).toEqual([])
  return out.pairs
}

function paramsOf(overrides: Partial<PlanGateParams> = {}): PlanGateParams {
  return {
    games: 8,
    seedBase: 5000,
    alternateFirstPlayer: true,
    alpha: GATE_DEFAULTS.alpha,
    minEffect: GATE_DEFAULTS.minEffect,
    concurrency: 1,
    traceSignatures: "lean",
    gameVersion: "v4.8.0",
    opponentDeckCode: "DECK-OPP",
    outDir: "D:/out",
    bootstrap: {
      ciMethod: "percentile-bootstrap",
      replicates: GATE_DEFAULTS.bootstrapReplicates,
      rngSeed: GATE_DEFAULTS.bootstrapSeed,
    },
    stall: { ...GATE_DEFAULTS.stall },
    ...overrides,
  }
}

function derivationOf(overrides: Partial<PlanGateReport["evidence"]> = {}): PlanGateReport["evidence"] {
  return {
    runDir: "D:/evidence/run-1",
    side: 0,
    sideSource: "run-dir",
    opponentSide: 1,
    opponentPlanFile: "D:/evidence/run-1/plan.side1.json",
    opponentKind: "plan",
    opponentDeckCode: "DECK-OPP",
    opponentDeckSource: "run-dir",
    gameVersionCandidate: "v4.8.0",
    gameVersionSource: "run-dir",
    evidence: {
      runDir: "D:/evidence/run-1",
      planIdSide0: "BASE00000001",
      planIdSide1: "OPP000000001",
      deckCodeSide0: "DECK-BASE",
      deckCodeSide1: "DECK-OPP",
      seedBase: 5000,
      games: 8,
      alternateFirstPlayer: true,
      alternation: { perGame: 8, mismatchedSeeds: [], alternateFirstPlayer: true },
    },
    errors: [],
    warnings: [],
    guards: ["guard-1"],
    ...overrides,
  }
}

function planRef(planId: string, deckCode = "DECK-BASE"): GatePlanRef {
  return { planFile: `D:/p/${planId}.json`, planId, deckCode }
}

function summaryOf(o: {
  planId: string
  results: readonly ("w" | "l" | "d")[]
  planSide?: 0 | 1
  avgRounds?: number
  rounds?: number
}): GateSideBatchSummary {
  const wins = o.results.filter((r) => r === "w").length
  const losses = o.results.filter((r) => r === "l").length
  const draws = o.results.filter((r) => r === "d").length
  const planSide = o.planSide ?? 0
  const rounds = o.rounds ?? 6
  return {
    planId: o.planId,
    games: o.results.length,
    wins,
    losses,
    draws,
    avgRounds: o.avgRounds ?? rounds,
    perGame: gamesOf(5000, o.results, planSide, rounds).map((g, i) => ({
      seed: g.seed,
      planSide: g.planSide,
      winner: g.winner,
      rounds: g.rounds,
      gameDir: `game-${String(i + 1).padStart(4, "0")}`,
    })),
  }
}

// ── 配对记分 / 逐种子配对 ─────────────────────────────────────────────

describe("plan-gate 配对记分与逐种子配对", () => {
  it("gateScoreOf：胜 1 / 平 0.5 / 负 0（0.5 记分口径，与 protocol v2/v3 同源）", () => {
    expect(gateScoreOf(0, 0)).toBe(1)
    expect(gateScoreOf(1, 0)).toBe(0)
    expect(gateScoreOf(null, 0)).toBe(0.5)
    expect(gateScoreOf(1, 1)).toBe(1)
    expect(gateScoreOf(0, 1)).toBe(0)
    expect(gateScoreOf(null, 1)).toBe(0.5)
  })

  it("seedPairsOf：按 seed 升序配对，Δ = revised − base，形态字段齐全", () => {
    const { pairs, errors, warnings } = seedPairsOf(
      gamesOf(100, ["l", "w", "d", "l"]),
      gamesOf(100, ["w", "l", "d", "d"]),
    )
    expect(errors).toEqual([])
    expect(warnings).toEqual([])
    expect(pairs.map((p) => p.seed)).toEqual([100, 101, 102, 103])
    expect(pairs.map((p) => p.diff)).toEqual([1, -1, 0, 0.5])
    expect(pairs[2]!.bothDrawPair).toBe(true)
    expect(pairs[3]!.drawPair).toBe(true)
    expect(pairs[3]!.bothDrawPair).toBe(false)
    expect(pairs[0]!.drawPair).toBe(false)
    expect(pairs.map((p) => p.baseScore)).toEqual([0, 1, 0.5, 0])
    expect(pairs.map((p) => p.revisedScore)).toEqual([1, 0, 0.5, 0.5])
  })

  it("planSide 逐种子不一致 ⇒ 报错（两侧不是同一批对局），不产出该配对", () => {
    const base = gamesOf(100, ["w", "w"], 0)
    const revised: GateSideGame[] = [
      { seed: 100, planSide: 0, winner: 0, rounds: 6 },
      { seed: 101, planSide: 1, winner: 1, rounds: 6 },
    ]
    const out = seedPairsOf(base, revised)
    expect(out.errors).toHaveLength(1)
    expect(out.errors[0]).toMatch(/执舵位不一致/)
    // 不合规的 seed 不产出配对，合规的 seed 照常配对（不静默丢合法样本）
    expect(out.pairs.map((p) => p.seed)).toEqual([100])
  })

  it("seedPairOf 直接调用：seed 不同 ⇒ 抛错（配对必须逐种子对齐）", () => {
    expect(() => seedPairOf(gamesOf(1, ["w"])[0]!, gamesOf(2, ["w"])[0]!)).toThrow(/seed 不一致/)
  })

  it("缺 seed / 重复 seed / 局数不等 ⇒ 报错（不静默丢样本）", () => {
    const missing = seedPairsOf(gamesOf(100, ["w", "w", "w"]), gamesOf(100, ["w", "w"]))
    expect(missing.errors.some((e) => e.includes("revised 批缺的 seed"))).toBe(true)
    expect(missing.errors.some((e) => e.includes("局数不一致"))).toBe(true)
    expect(missing.pairs).toHaveLength(2)
    const dup = seedPairsOf(
      [...gamesOf(100, ["w"]), ...gamesOf(100, ["l"])],
      [...gamesOf(100, ["w"]), ...gamesOf(100, ["l"])],
    )
    expect(dup.errors.some((e) => e.includes("seed 100 重复出现"))).toBe(true)
  })

  it("round-cap 逐局投影：达到 roundCapRatio × maxRounds 的种子被标记", () => {
    const { pairs } = seedPairsOf(gamesOf(1, ["w"], 0, 15), gamesOf(1, ["w"], 0, 6))
    expect(pairs[0]!.roundCapPair).toBe(true)
    const { pairs: calm } = seedPairsOf(gamesOf(1, ["w"], 0, 8), gamesOf(1, ["w"], 0, 6))
    expect(calm[0]!.roundCapPair).toBe(false)
  })
})

// ── 配对估计器 ────────────────────────────────────────────────────────

describe("plan-gate 配对估计器（bootstrap 百分位 CI + 符号检验）", () => {
  it("恒定改进 ⇒ adopt（CI 下界 > 0），adoptionBlocked=false / exit=0", () => {
    const pairs = pairsOf(["l", "l", "l", "l", "l", "l", "l", "l"], ["w", "w", "w", "w", "w", "w", "w", "w"])
    const pr = pairedReadingOf(pairs)
    expect(pr.n).toBe(8)
    expect(pr.meanDiff).toBe(1)
    expect(pr.meanDiffPp).toBe(100)
    expect(pr.equivDeltaWrPp).toBe(200)
    expect(pr.sd).toBe(0)
    expect(pr.ci!.lower).toBe(1)
    expect(pr.ci!.upper).toBe(1)
    expect(pr.sign.revisedBetter).toBe(8)
    expect(pr.sign.baseBetter).toBe(0)
    expect(pr.sign.ties).toBe(0)
    expect(pr.sign.pValueTwoSided).toBeCloseTo(2 / 256, 12)
    const j = judgeGate({ n: pr.n, diffs: pairs.map((p) => p.diff), ci: pr.ci })
    expect(j.verdict).toBe("adopt")
    expect(j.exitCode).toBe(0)
    expect(j.adoptionBlocked).toBe(false)
    expect(j.guard).toBeNull()
  })

  it("恒定退化 ⇒ reject（CI 上界 ≤ 0），exit=1", () => {
    const pairs = pairsOf(["w", "w", "w", "w"], ["l", "l", "l", "l"])
    const pr = pairedReadingOf(pairs)
    expect(pr.meanDiffPp).toBe(-100)
    const j = judgeGate({ n: pr.n, diffs: pairs.map((p) => p.diff), ci: pr.ci })
    expect(j.verdict).toBe("reject")
    expect(j.exitCode).toBe(1)
    expect(j.adoptionBlocked).toBe(true)
    expect(j.reason).toMatch(/上界/)
  })

  it("交替胜负 ⇒ inconclusive（区间跨 0），exit=2，实用档放行但留痕", () => {
    const pairs = pairsOf(["l", "w", "l", "w", "l", "w", "l", "w"], ["w", "l", "w", "l", "w", "l", "w", "l"])
    const pr = pairedReadingOf(pairs)
    expect(pr.meanDiff).toBe(0)
    expect(pr.ci!.lower).toBeLessThan(0)
    expect(pr.ci!.upper).toBeGreaterThan(0)
    const j = judgeGate({ n: pr.n, diffs: pairs.map((p) => p.diff), ci: pr.ci })
    expect(j.verdict).toBe("inconclusive")
    expect(j.exitCode).toBe(2)
    expect(j.guard).toBeNull()
    // 实用档（2026-09-18 用户裁定）：普通 inconclusive 放行但留痕；守卫触发的 inconclusive 仍阻止（见下几条）
    expect(j.adoptionBlocked).toBe(false)
    expect(j.adoptionNote).toBe("inconclusive-adopted-without-strength-evidence")
  })

  it("全平局（stall 形态）⇒ 守卫 zero-difference ⇒ inconclusive（不伪装成「显著不升」）", () => {
    const pairs = pairsOf(["d", "d", "d", "d"], ["d", "d", "d", "d"])
    const pr = pairedReadingOf(pairs)
    expect(pr.meanDiff).toBe(0)
    expect(pr.ci!.lower).toBe(0)
    expect(pr.ci!.upper).toBe(0)
    expect(pr.drawPairs).toBe(4)
    expect(pr.bothDrawPairs).toBe(4)
    expect(pr.splitDrawPairs).toBe(0)
    expect(pr.decisivePairs).toBe(0)
    expect(pr.decisiveOnly).toBeNull()
    expect(pr.sign.revisedBetter).toBe(0)
    expect(pr.sign.baseBetter).toBe(0)
    expect(pr.sign.ties).toBe(4)
    expect(pr.sign.pValueTwoSided).toBe(1)
    const j = judgeGate({ n: pr.n, diffs: pairs.map((p) => p.diff), ci: pr.ci })
    expect(j.verdict).toBe("inconclusive")
    expect(j.guard).toBe("zero-difference")
    expect(j.adoptionBlocked).toBe(true)
  })

  it("两侧逐局同结果（全胜 + 全胜）⇒ 同为零差分守卫（零信息，不给结论）", () => {
    const pairs = pairsOf(["w", "w", "w"], ["w", "w", "w"])
    const pr = pairedReadingOf(pairs)
    const j = judgeGate({ n: pr.n, diffs: pairs.map((p) => p.diff), ci: pr.ci })
    expect(j.verdict).toBe("inconclusive")
    expect(j.guard).toBe("zero-difference")
  })

  it("n=1 边界 ⇒ 守卫 insufficient-pairs（bootstrap 在 n=1 上不可用）", () => {
    const pairs = pairsOf(["l"], ["w"])
    const pr = pairedReadingOf(pairs)
    expect(pr.n).toBe(1)
    expect(pr.sd).toBeNull()
    expect(pr.mde80Pp).toBeNull()
    const j = judgeGate({ n: pr.n, diffs: pairs.map((p) => p.diff), ci: pr.ci })
    expect(j.verdict).toBe("inconclusive")
    expect(j.guard).toBe("insufficient-pairs")
    expect(j.adoptionBlocked).toBe(true)
  })

  it("n=0 / ci=null ⇒ 守卫 no-pairs", () => {
    const j = judgeGate({ n: 0, diffs: [], ci: null })
    expect(j.verdict).toBe("inconclusive")
    expect(j.guard).toBe("no-pairs")
    const j2 = judgeGate({ n: 4, diffs: [1, 1, 1, 1], ci: null })
    expect(j2.guard).toBe("no-pairs")
  })

  it("--min-effect > 0：要求最小增益（下界必须越过阈值）；reject 仍只看上界 ≤ 0", () => {
    const pairs = pairsOf(["l", "l", "l", "l"], ["w", "w", "w", "w"])
    const diffs = pairs.map((p) => p.diff)
    const pr = pairedReadingOf(pairs)
    // min-effect = 0.5：下界 1 > 0.5 ⇒ adopt
    expect(judgeGate({ n: pr.n, diffs, ci: pr.ci, minEffect: 0.5 }).verdict).toBe("adopt")
    // min-effect = 1.0：下界 1 不 > 1 ⇒ inconclusive（增益未达要求）
    const strict = judgeGate({ n: pr.n, diffs, ci: pr.ci, minEffect: 1 })
    expect(strict.verdict).toBe("inconclusive")
    expect(strict.guard).toBeNull()
    // 恒定退化 + min-effect：上界 ≤ 0 恒 reject（与 min-effect 无关）
    const worse = pairsOf(["w", "w"], ["l", "l"])
    expect(judgeGate({ n: 2, diffs: worse.map((p) => p.diff), ci: pairedReadingOf(worse).ci, minEffect: 0.9 }).verdict).toBe("reject")
  })

  it("alpha 参数化：99% 区间不窄于 95%（同一重抽样集的分位数单调）", () => {
    const diffs = [1, 1, 0, 0, -1, 1, 0, 1]
    const w95 = bootstrapPercentileCiOf(diffs, 0.05)!
    const w99 = bootstrapPercentileCiOf(diffs, 0.01)!
    expect(w99.halfWidth).toBeGreaterThanOrEqual(w95.halfWidth)
    expect(w95.level).toBeCloseTo(0.95, 12)
    expect(w99.level).toBeCloseTo(0.99, 12)
    expect(w95.method).toBe("percentile-bootstrap")
  })

  it("确定性：同输入两次 bootstrap 逐位相同；replicates=1 ⇒ 退化为点（下界=上界）；空样本 ⇒ null", () => {
    const diffs = [1, 0, -1, 0.5, 1, -0.5, 0, 1]
    expect(bootstrapPercentileCiOf(diffs, 0.05)).toEqual(bootstrapPercentileCiOf(diffs, 0.05))
    const single = bootstrapPercentileCiOf(diffs, 0.05, { replicates: 1, seed: 1 })!
    expect(single.rngSeed).toBe(1)
    expect(single.replicates).toBe(1)
    expect(single.lower).toBe(single.upper)
    expect(bootstrapPercentileCiOf([], 0.05)).toBeNull()
  })

  it("符号检验：剔除零差分、p 值双侧封顶 1（ties 单列）", () => {
    expect(signTestOf([1, -1, 0, 0.5])).toMatchObject({ revisedBetter: 2, baseBetter: 1, ties: 1, n: 4 })
    expect(signTestOf([1, -1]).pValueTwoSided).toBe(1)
    // m=5、k=min(4,1)=1 ⇒ p = 2·P(X≤1) = 2·(1+5)/32 = 0.375
    expect(signTestOf([1, 1, 1, 1, -1]).pValueTwoSided).toBeCloseTo((2 * (1 + 5)) / 32, 12)
    expect(signTestOf([])).toMatchObject({ n: 0, pValueTwoSided: 1 })
  })

  it("敏感性口径 decisiveOnly：只留两局皆分胜负的种子；含平局时样本更小", () => {
    const pairs = pairsOf(["l", "d", "l", "w"], ["w", "d", "w", "l"])
    const pr = pairedReadingOf(pairs)
    expect(pr.n).toBe(4)
    expect(pr.drawPairs).toBe(1)
    expect(pr.decisivePairs).toBe(3)
    expect(pr.decisiveOnly!.n).toBe(3)
    expect(pr.decisiveOnly!.meanDiffPp).toBeCloseTo(((1 + 1 - 1) / 3) * 100, 10)
  })

  it("exitCodeOf 契约：adopt=0 / reject=1 / inconclusive=2 / no-op=1", () => {
    expect(exitCodeOf("adopt")).toBe(0)
    expect(exitCodeOf("reject")).toBe(1)
    expect(exitCodeOf("inconclusive")).toBe(2)
    expect(exitCodeOf("no-op")).toBe(1)
    const noOp = judgeGate({ noOp: true, n: 0, diffs: [], ci: null })
    expect(noOp.verdict).toBe("no-op")
    expect(noOp.exitCode).toBe(1)
    expect(noOp.adoptionBlocked).toBe(true)
    expect(noOp.guard).toBe("no-op")
  })

  it("clusterBySeed：按 raw seed 聚类重抽样对组内顺序不变，缺省不写 clusterBySeed 键", () => {
    const legacy = pairedReadingOf(pairsOf(["l", "l", "l", "l"], ["w", "w", "l", "w"]))
    expect("clusterBySeed" in legacy.method).toBe(false)

    // 同 seed 下两个高度相关的座位（同赢同输）：聚类 CI 反映有效种子集群数，且与群内顺序无关
    const buildPairs = (reverseOrder: boolean): GateSeedPairReading[] => {
      const seeds = [101, 102, 103, 104, 105, 106]
      const rows: GateSeedPairReading[] = []
      for (const seed of seeds) {
        const win = seed <= 104
        const g0 = seedPairOf(
          { seed, planSide: 0, winner: win ? 1 : 0, rounds: 5 },
          { seed, planSide: 0, winner: win ? 0 : 1, rounds: 5 },
        )
        const g1 = seedPairOf(
          { seed, planSide: 1, winner: win ? 0 : 1, rounds: 5 },
          { seed, planSide: 1, winner: win ? 1 : 0, rounds: 5 },
        )
        rows.push(...(reverseOrder ? [g1, g0] : [g0, g1]))
      }
      return rows
    }
    const r1 = pairedReadingOf(buildPairs(false), { clusterBySeed: true, replicates: 400, seed: 42 })
    const r2 = pairedReadingOf(buildPairs(true), { clusterBySeed: true, replicates: 400, seed: 42 })
    expect(r1.method.clusterBySeed).toBe(true)
    expect(r1.ci).toEqual(r2.ci)
    expect(bootstrapClusteredPercentileCiOf([], 0.05)).toBeNull()
  })
})

// ── 证据 run 目录推导（对局一致性 + 断言保卫）──────────────────────────

function artifactsOf(overrides: Partial<GateEvidenceArtifacts> = {}): GateEvidenceArtifacts {
  return {
    runDir: "D:/evidence/run-1",
    summary: {
      planId: "BASE00000001",
      gameVersion: "v4.8.0",
      seedBase: 5000,
      games: 8,
      alternateFirstPlayer: true,
      perGame: [
        { seed: 5000, planSide: 0 },
        { seed: 5001, planSide: 1 },
      ],
    },
    summarySide1: { planId: "OPP000000001" },
    planSide0: { planId: "BASE00000001", context: { deckCode: "DECK-BASE" } },
    planSide1: { planId: "OPP000000001", context: { deckCode: "DECK-OPP" } },
    ...overrides,
  }
}

describe("plan-gate 证据 run 目录推导", () => {
  it("side 0：从 summary.planId 匹配 --base，对手取 plan.side1.json（牌表/版本同源）", () => {
    const d = deriveGateEvidence({ artifacts: artifactsOf(), basePlanId: "BASE00000001", gate: { seedBase: 5000, games: 8 } })
    expect(d.errors).toEqual([])
    expect(d.side).toBe(0)
    expect(d.sideSource).toBe("run-dir")
    expect(d.opponentSide).toBe(1)
    expect(d.opponentPlanFile).toBe("D:/evidence/run-1/plan.side1.json")
    expect(d.opponentKind).toBe("plan")
    expect(d.opponentDeckCode).toBe("DECK-OPP")
    expect(d.opponentDeckSource).toBe("run-dir")
    expect(d.gameVersionCandidate).toBe("v4.8.0")
    expect(d.gameVersionSource).toBe("run-dir")
    expect(d.evidence.seedBase).toBe(5000)
    expect(d.evidence.alternation).toEqual({ perGame: 2, mismatchedSeeds: [], alternateFirstPlayer: true })
    expect(d.guards.join("\n")).toMatch(/side=0/)
  })

  it("side 1：从 summary.side1.json 的 planId 匹配，对手取 plan.side0.json", () => {
    const d = deriveGateEvidence({
      artifacts: artifactsOf({
        summary: { planId: "OPP000000001", gameVersion: "v4.8.0", seedBase: 5000, games: 8, alternateFirstPlayer: true },
        summarySide1: { planId: "BASE00000001" },
        planSide0: { planId: "OPP000000001", context: { deckCode: "DECK-OPP" } },
        planSide1: { planId: "BASE00000001", context: { deckCode: "DECK-BASE" } },
      }),
      basePlanId: "BASE00000001",
      gate: { seedBase: 5000, games: 8 },
    })
    expect(d.errors).toEqual([])
    expect(d.side).toBe(1)
    expect(d.opponentSide).toBe(0)
    expect(d.opponentPlanFile).toBe("D:/evidence/run-1/plan.side0.json")
    expect(d.opponentDeckCode).toBe("DECK-OPP")
  })

  it("断言保卫：planId 两侧都不匹配 ⇒ fail-fast（报缺什么）", () => {
    const d = deriveGateEvidence({
      artifacts: artifactsOf({
        summary: { planId: "OTHER", games: 8 },
        summarySide1: { planId: "OTHER2" },
        planSide0: { planId: "OTHER", context: { deckCode: "D" } },
        planSide1: { planId: "OTHER2", context: { deckCode: "D2" } },
      }),
      basePlanId: "BASE00000001",
      gate: { seedBase: 5000, games: 8 },
    })
    expect(d.side).toBeNull()
    expect(d.errors.join("\n")).toMatch(/读不出 --base 计划所下的侧别/)
    expect(d.errors.join("\n")).toMatch(/BASE00000001/)
  })

  it("断言保卫：缺 summary.json ⇒ 报错；侧别仍可由归档计划读出（归档为权威）", () => {
    const d = deriveGateEvidence({
      artifacts: artifactsOf({ summary: null }),
      basePlanId: "BASE00000001",
      gate: { seedBase: 5000, games: 8 },
    })
    expect(d.errors.join("\n")).toMatch(/缺 summary.json/)
    expect(d.side).toBe(0)
    expect(d.gameVersionCandidate).toBeNull()
    expect(d.guards.join("\n")).toMatch(/CURRENT_VERSION/)
  })

  it("断言保卫：side=1 而证据目录缺 plan.side0.json ⇒ fail-fast（baseline 不能当主计划）", () => {
    const d = deriveGateEvidence({
      artifacts: artifactsOf({
        summary: { planId: "OPP000000001", games: 8 },
        summarySide1: { planId: "BASE00000001" },
        planSide0: null,
        planSide1: { planId: "BASE00000001", context: { deckCode: "DECK-BASE" } },
      }),
      basePlanId: "BASE00000001",
      gate: { seedBase: 5000, games: 8 },
    })
    expect(d.side).toBe(1)
    expect(d.errors.join("\n")).toMatch(/缺 plan.side0.json/)
  })

  it("side=0 且无对手计划归档：回落 baseline + 显式对手牌表（warning + guard 行）", () => {
    const d = deriveGateEvidence({
      artifacts: artifactsOf({ planSide1: null, summarySide1: null }),
      overrides: { opponentDeck: "DECK-EXPLICIT" },
      basePlanId: "BASE00000001",
      gate: { seedBase: 5000, games: 8 },
    })
    expect(d.errors).toEqual([])
    expect(d.opponentPlanFile).toBeNull()
    expect(d.opponentKind).toBe("baseline")
    expect(d.opponentDeckCode).toBe("DECK-EXPLICIT")
    expect(d.opponentDeckSource).toBe("explicit")
    expect(d.warnings.join("\n")).toMatch(/回落显式 --opponent-deck/)
    expect(d.guards.join("\n")).toMatch(/baseline/)
  })

  it("读不出对手牌表且无显式覆盖 ⇒ fail-fast 报缺什么", () => {
    const d = deriveGateEvidence({
      artifacts: artifactsOf({ planSide1: null, summarySide1: null }),
      basePlanId: "BASE00000001",
      gate: { seedBase: 5000, games: 8 },
    })
    expect(d.opponentDeckCode).toBeNull()
    expect(d.errors.join("\n")).toMatch(/读不出对手牌表/)
  })

  it("显式覆盖与 run-dir 冲突 ⇒ 以 run-dir 为准 + warning（side / 对手牌表 / 版本三条）", () => {
    const d = deriveGateEvidence({
      artifacts: artifactsOf(),
      overrides: { side: 1, opponentDeck: "DECK-OTHER", gameVersion: "v5.0.0" },
      basePlanId: "BASE00000001",
      gate: { seedBase: 5000, games: 8 },
    })
    expect(d.errors).toEqual([])
    expect(d.side).toBe(0)
    expect(d.opponentDeckCode).toBe("DECK-OPP")
    expect(d.gameVersionCandidate).toBe("v4.8.0")
    expect(d.warnings.some((w) => w.includes("--side 1") && w.includes("以 run-dir 为准"))).toBe(true)
    expect(d.warnings.some((w) => w.includes("--opponent-deck=DECK-OTHER"))).toBe(true)
    expect(d.warnings.some((w) => w.includes("--game-version=v5.0.0"))).toBe(true)
  })

  it("planId 不匹配 + 显式 --side ⇒ 降级 warning 并用显式侧别", () => {
    const d = deriveGateEvidence({
      artifacts: artifactsOf({
        summary: { planId: "OTHER" },
        summarySide1: { planId: "OTHER2" },
        planSide0: { planId: "OTHER", context: { deckCode: "D" } },
        planSide1: { planId: "OTHER2", context: { deckCode: "D2" } },
      }),
      overrides: { side: 1 },
      basePlanId: "BASE00000001",
      gate: { seedBase: 5000, games: 8 },
    })
    expect(d.errors).toEqual([])
    expect(d.side).toBe(1)
    expect(d.sideSource).toBe("explicit")
    expect(d.warnings.join("\n")).toMatch(/都不等于/)
  })

  it("镜像自比（两侧 planId 相同）⇒ 合法证据链：对手 = 该树自身，side 记 0 + warning", () => {
    const d = deriveGateEvidence({
      artifacts: artifactsOf({
        summary: { planId: "BASE00000001", games: 8 },
        summarySide1: { planId: "BASE00000001" },
        planSide0: { planId: "BASE00000001", context: { deckCode: "DECK-M" } },
        planSide1: { planId: "BASE00000001", context: { deckCode: "DECK-M" } },
      }),
      basePlanId: "BASE00000001",
      gate: { seedBase: 5000, games: 8 },
    })
    expect(d.errors).toEqual([])
    expect(d.side).toBe(0)
    expect(d.sideSource).toBe("run-dir")
    expect(d.opponentPlanFile).toBe("D:/evidence/run-1/plan.side1.json")
    expect(d.opponentDeckCode).toBe("DECK-M")
    expect(d.warnings.join("\n")).toMatch(/镜像自比批/)
  })

  it("归档计划与 summary 的 planId 不自洽 ⇒ 产物异常 warning（不阻断）", () => {
    const d = deriveGateEvidence({
      artifacts: artifactsOf({ planSide0: { planId: "BASE00000001", context: { deckCode: "D" } }, summary: { planId: "OTHER", games: 8 } }),
      basePlanId: "BASE00000001",
      gate: { seedBase: 5000, games: 8 },
    })
    expect(d.warnings.join("\n")).toMatch(/归档计划与 summary 的 planId 不自洽/)
  })

  it("无 --run-dir：须显式 --side 与 --opponent-deck（对局一致性口径）", () => {
    const missing = deriveGateEvidence({ artifacts: null, basePlanId: "BASE00000001", gate: { seedBase: 1, games: 4 } })
    expect(missing.errors.some((e) => e.includes("须显式 --side"))).toBe(true)
    expect(missing.errors.some((e) => e.includes("须显式 --opponent-deck"))).toBe(true)
    const ok = deriveGateEvidence({
      artifacts: null,
      overrides: { side: 0, opponentDeck: "DECK-OPP" },
      basePlanId: "BASE00000001",
      gate: { seedBase: 1, games: 4 },
    })
    expect(ok.errors).toEqual([])
    expect(ok.side).toBe(0)
    expect(ok.sideSource).toBe("explicit")
    expect(ok.opponentKind).toBe("baseline")
    expect(ok.gameVersionCandidate).toBeNull()
    expect(ok.gameVersionSource).toBe("none")
    expect(ok.guards.join("\n")).toMatch(/CURRENT_VERSION/)
  })

  it("seedBase 不一致 / 证据局数不同 / 未开交替 / 交替不自洽 ⇒ 降级 warning 或 guard 行", () => {
    const d = deriveGateEvidence({
      artifacts: artifactsOf({
        summary: {
          planId: "BASE00000001",
          gameVersion: "v4.8.0",
          seedBase: 777,
          games: 4,
          alternateFirstPlayer: false,
          perGame: [{ seed: 777, planSide: 1 }],
        },
      }),
      basePlanId: "BASE00000001",
      gate: { seedBase: 5000, games: 8 },
    })
    expect(d.warnings.some((w) => w.includes("seedBase=777") && w.includes("--seed-base=5000"))).toBe(true)
    expect(d.warnings.some((w) => w.includes("未开 alternateFirstPlayer"))).toBe(true)
    expect(d.warnings.some((w) => w.includes("执舵位与该 run 自身 seedBase 的交替纪律不符"))).toBe(true)
    expect(d.guards.some((g) => g.includes("证据 run 是 4 局/批"))).toBe(true)
  })

  it("旧产物未标注 gameVersion ⇒ config 档回落 --game-version（warning）", () => {
    const d = deriveGateEvidence({
      artifacts: artifactsOf({ summary: { planId: "BASE00000001", games: 8 } }),
      overrides: { gameVersion: "v4.8.0" },
      basePlanId: "BASE00000001",
      gate: { seedBase: 5000, games: 8 },
    })
    expect(d.gameVersionCandidate).toBe("v4.8.0")
    expect(d.gameVersionSource).toBe("explicit")
    expect(d.warnings.join("\n")).toMatch(/未标注 gameVersion/)
  })
})

describe("plan-gate 版本三档解析（V0 解析序的第一档）", () => {
  it("config 档透传 + 计划声明读出", () => {
    const r = resolveGateVersion({ gameVersionCandidate: "v4.8.0", declaredVersions: ["v4.8.0", "v4.8.0", undefined] })
    expect(r.errors).toEqual([])
    expect(r.configCandidate).toBe("v4.8.0")
    expect(r.declared).toBe("v4.8.0")
    expect(r.guards.join("\n")).toMatch(/config 档 = v4.8.0/)
  })

  it("计划声明版本不一致 ⇒ fail-fast（两臂不同词表）", () => {
    const r = resolveGateVersion({ gameVersionCandidate: null, declaredVersions: ["v4.8.0", "v5.0.0"] })
    expect(r.errors.join("\n")).toMatch(/声明的 gameVersion 不一致/)
  })

  it("config 档缺 ⇒ guard 行写明回落 CURRENT_VERSION", () => {
    const r = resolveGateVersion({ gameVersionCandidate: null, declaredVersions: [undefined, undefined] })
    expect(r.errors).toEqual([])
    expect(r.declared).toBeUndefined()
    expect(r.guards.join("\n")).toMatch(/CURRENT_VERSION/)
  })
})

// ── 报告装配与渲染 ────────────────────────────────────────────────────

describe("plan-gate 报告装配与渲染", () => {
  // 8 局：base 全负，revised 6 胜 2 平 ⇒ Δ = [1×6, 0.5×2]（非退化区间，均值 87.5pp）
  const BASE_RESULTS = ["l", "l", "l", "l", "l", "l", "l", "l"] as const
  const REVISED_RESULTS = ["w", "w", "w", "w", "w", "w", "d", "d"] as const
  const baseSummary = summaryOf({ planId: "BASE00000001", results: BASE_RESULTS })
  const revisedSummary = summaryOf({ planId: "REVISED00001", results: REVISED_RESULTS })

  function assemble(overrides: Partial<Parameters<typeof assembleGateReport>[0]> = {}): PlanGateReport {
    return assembleGateReport({
      params: paramsOf(),
      evidence: derivationOf(),
      plans: { base: planRef("BASE00000001"), revised: planRef("REVISED00001") },
      noOp: false,
      pairs: pairsOf(BASE_RESULTS, REVISED_RESULTS),
      baseSummary,
      revisedSummary,
      runs: {
        base: "runs/base",
        revised: "runs/revised",
        configs: { base: "configs/base.json", revised: "configs/revised.json" },
      },
      warnings: ["w1"],
      ...overrides,
    })
  }

  it("装配：判据来自配对 Δ，读数来自两批 summary（复用 protocol-v3 的 0.5 记分 / ΔWR / drawRate）", () => {
    const report = assemble()
    expect(report.version).toBe("PlanGateV1")
    expect(report.verdict).toBe("adopt")
    expect(report.exitCode).toBe(0)
    expect(report.adoptionBlocked).toBe(false)
    expect(report.thresholds).toMatchObject({ level: 0.95, minEffectPp: 0, minEffectEquivDeltaWrPp: 0 })
    expect(report.paired.n).toBe(8)
    expect(report.paired.meanDiffPp).toBeCloseTo(87.5, 10)
    expect(report.paired.equivDeltaWrPp).toBeCloseTo(175, 10)
    expect(report.paired.ci!.lower).toBeGreaterThan(0.5)
    expect(report.paired.ci!.upper).toBeLessThanOrEqual(1)
    // 非配对读数（base 0W8L / revised 6W0L2D；单方向 partial 口径）
    expect(report.readings.base.aWins).toBe(0)
    expect(report.readings.base.bWins).toBe(8)
    expect(report.readings.base.aWinRate).toBeCloseTo(0, 12)
    expect(report.readings.base.deltaWR).toBeCloseTo(-1, 12)
    expect(report.readings.base.stall.stall).toBe(false)
    expect(report.readings.revised.aWins).toBe(6)
    expect(report.readings.revised.draws).toBe(2)
    expect(report.readings.revised.aWinRate).toBeCloseTo(0.875, 12)
    expect(report.readings.revised.deltaWR).toBeCloseTo(1, 12)
    expect(report.readings.revised.drawRate).toBeCloseTo(0.25, 12)
    expect(report.readings.base.warnings).toEqual([])
    expect(report.readings.pooledStall.stall).toBe(false)
    expect(report.runs.mainPlanOf).toBe("gate-plan")
    expect(report.runs.configs.revised).toBe("configs/revised.json")
    expect(report.warnings).toEqual(["w1"])
    expect(report.guards.join("\n")).toMatch(/三区判据/)
    expect(report.guards.join("\n")).toMatch(/guard-1/)
  })

  it("stall 形态（全平局）⇒ 池化 stall = draw-dominated，且守卫 zero-difference", () => {
    const report = assemble({
      pairs: pairsOf(["d", "d", "d", "d"], ["d", "d", "d", "d"]),
      baseSummary: summaryOf({ planId: "BASE00000001", results: ["d", "d", "d", "d"], avgRounds: 15 }),
      revisedSummary: summaryOf({ planId: "REVISED00001", results: ["d", "d", "d", "d"], avgRounds: 15 }),
    })
    expect(report.verdict).toBe("inconclusive")
    expect(report.verdictGuard).toBe("zero-difference")
    expect(report.readings.pooledStall.stall).toBe(true)
    expect(report.readings.pooledStall.reasons).toContain("draw-dominated")
    expect(report.paired.bothDrawPairs).toBe(4)
  })

  it("side=1 时 runs.mainPlanOf = opponent-plan；零修订 ⇒ no-op + 未跑局", () => {
    const side1 = assemble({ evidence: derivationOf({ side: 1, opponentSide: 0 }) })
    expect(side1.runs.mainPlanOf).toBe("opponent-plan")
    const noOp = assemble({
      noOp: true,
      pairs: [],
      baseSummary: null,
      revisedSummary: null,
      runs: { base: null, revised: null, configs: { base: null, revised: null } },
    })
    expect(noOp.verdict).toBe("no-op")
    expect(noOp.exitCode).toBe(1)
    expect(noOp.adoptionBlocked).toBe(true)
    expect(noOp.paired.n).toBe(0)
    expect(noOp.runs.mainPlanOf).toBeNull()
  })

  it("sideReadingOf：单方向 partial 口径（不把缺的方向当 0 胜），无 summary ⇒ missing", () => {
    const reading = sideReadingOf({
      label: "base",
      opponentLabel: "opponent",
      runDir: "runs/base",
      summary: null,
      stall: { ...GATE_DEFAULTS.stall },
    })
    expect(reading.missing).toBe(true)
    expect(reading.directions).toBe(0)
    expect(reading.aWinRate).toBeNull()
    const single = sideReadingOf({
      label: "base",
      opponentLabel: "opponent",
      runDir: "runs/base",
      summary: summaryOf({ planId: "B", results: ["w", "l", "d"] }),
      stall: { ...GATE_DEFAULTS.stall },
    })
    expect(single.directions).toBe(1)
    expect(single.aWins).toBe(1)
    expect(single.bWins).toBe(1)
    expect(single.draws).toBe(1)
    expect(single.aWinRate).toBeCloseTo(0.5, 12)
    expect(single.deltaWR).toBeCloseTo(0, 12)
    expect(single.drawRate).toBeCloseTo(1 / 3, 12)
    // 闸内特有说明行替代 protocol-v3 的「只有一个方向」告警
    expect(single.warnings.every((w) => !w.includes("只有一个方向"))).toBe(true)
  })

  it("渲染：结论行、判据/阈值、证据链、配对表、读数表、目录与判读纪律齐备", () => {
    const md = renderPlanGateMarkdown(assemble())
    expect(md).toContain("# plan:gate 报告")
    expect(md).toContain("## 结论：ADOPT（采纳） · exit=0 · 放行")
    expect(md).toContain("`adopt` ⟺ 配对 Δ 的 95.0% CI 下界")
    expect(md).toContain("## 对局一致性（证据链）")
    expect(md).toContain("D:/evidence/run-1/plan.side1.json")
    expect(md).toContain("## 配对统计（主口径：逐种子差分）")
    expect(md).toContain("n = 8 对")
    expect(md).toContain("## 非配对参考读数")
    expect(md).toContain("stall 判据（§10.18）")
    expect(md).toContain("## 逐种子配对明细")
    expect(md).toContain("| 5000 | 0 |")
    expect(md).toContain("`runs/base`")
    expect(md).toContain("⚠️ w1")
    expect(md).toContain("判读纪律")
    const noOpMd = renderPlanGateMarkdown(assemble({
      noOp: true,
      pairs: [],
      baseSummary: null,
      revisedSummary: null,
      runs: { base: null, revised: null, configs: { base: null, revised: null } },
    }))
    expect(noOpMd).toContain("NO-OP（零修订，拒绝类）")
    expect(noOpMd).toContain("无配对样本（零修订 / 未跑局）")
  })
})

// ── 配对回合数读数（2026-10-09 L1-4 遗留 ③：`plan.avgRounds` 的内接读数）────────
//
// 缺口：`gate-report.json` 只有胜率读数（meanDiffPp + CI + pairs）⇒ `plan.avgRounds` claim
// 的内接路径恒 deferred。本批增**增量可选键** `rounds`（旧产物无此键 ⇒ 读侧按 n/a）。
// 差分口径 = 与胜率差分**同一**逐种子配对口径：先逐种子取差，再对配对样本取均值。

/** 逐种子逐局回合数各不相同的合成批跑样本（配对数 = results.length） */
function gamesWithRounds(
  seedBase: number,
  results: readonly ("w" | "l" | "d")[],
  rounds: readonly number[],
  planSide: 0 | 1 = 0,
): GateSideGame[] {
  expect(rounds.length).toBe(results.length)
  return results.map((r, i) => ({
    seed: seedBase + i,
    planSide,
    winner: r === "d" ? null : r === "w" ? planSide : ((1 - planSide) as 0 | 1),
    rounds: rounds[i] as number,
  }))
}

describe("plan-gate 配对回合数读数（rounds 增量键）", () => {
  it("roundsReadingOf：逐种子配对差再平均（= revisedAvg − baseAvg 的恒等式），n=0 ⇒ 全 null 不编造 0", () => {
    // base = [4,6,8,10]（均值 7）；revised = [5,5,7,12]（均值 7.25）；逐种子差 = [+1,−1,−1,+2]（均值 +0.25）
    const pairs = seedPairsOf(
      gamesWithRounds(7000, ["w", "w", "l", "d"], [4, 6, 8, 10]),
      gamesWithRounds(7000, ["w", "l", "w", "d"], [5, 5, 7, 12]),
    ).pairs
    const r: GateRoundsReading = roundsReadingOf(pairs)
    expect(r.n).toBe(4)
    expect(r.baseAvg).toBeCloseTo(7, 10)
    expect(r.revisedAvg).toBeCloseTo(7.25, 10)
    expect(r.diffAvg).toBeCloseTo(0.25, 10)
    expect(r.method).toBe("paired-mean-of-per-seed-round-diffs")
    // 恒等式：同一配对样本下，逐种子差均值 = 两侧均值之差（写死口径，防读侧自行猜测）
    expect(r.diffAvg).toBeCloseTo((r.revisedAvg as number) - (r.baseAvg as number), 12)
    // 非整除值照样按配对样本算（不是"两批各自全体平均再减"）
    const odd = seedPairsOf(
      gamesWithRounds(8000, ["w", "l", "w"], [1, 2, 4]),
      gamesWithRounds(8000, ["l", "w", "w"], [2, 4, 4]),
    ).pairs
    const o = roundsReadingOf(odd)
    expect(o.baseAvg).toBeCloseTo(7 / 3, 12)
    expect(o.revisedAvg).toBeCloseTo(10 / 3, 12)
    expect(o.diffAvg).toBeCloseTo(1, 12)
    // 零配对样本（零修订 / 未跑局）⇒ 三个均值全 null（缺失不是 0）
    expect(roundsReadingOf([])).toEqual({
      n: 0,
      baseAvg: null,
      revisedAvg: null,
      diffAvg: null,
      method: "paired-mean-of-per-seed-round-diffs",
    })
  })

  it("装配：gate-report.json 带 rounds 键（新旧两批 summary 的逐局回合数 ⇒ 配对差）；钉死旧产物按 n/a", () => {
    const report = assembleGateReport({
      params: paramsOf(),
      evidence: derivationOf(),
      plans: { base: planRef("BASE00000001"), revised: planRef("REVISED00001") },
      noOp: false,
      pairs: seedPairsOf(
        gamesWithRounds(7000, ["w", "w", "l", "d"], [4, 6, 8, 10]),
        gamesWithRounds(7000, ["w", "l", "w", "d"], [5, 5, 7, 12]),
      ).pairs,
      baseSummary: null,
      revisedSummary: null,
      runs: { base: "runs/base", revised: "runs/revised", configs: { base: null, revised: null } },
    })
    expect(report.rounds).toEqual({
      n: 4,
      baseAvg: 7,
      revisedAvg: 7.25,
      diffAvg: 0.25,
      method: "paired-mean-of-per-seed-round-diffs",
    })
    // 增量**可选**键：旧产物（本键之前落盘的 gate-report.json）没有该键 ⇒ 读侧必须能按 undefined 处理
    const legacy = JSON.parse(JSON.stringify(report)) as PlanGateReport
    delete (legacy as { rounds?: unknown }).rounds
    expect(legacy.rounds).toBeUndefined()
    expect((legacy.rounds as GateRoundsReading | undefined)?.diffAvg ?? null).toBeNull()
    // 线序（JSON 落盘形态）里 rounds 出现在 paired 之后、readings 之前——与渲染/读侧顺序无关，只是锚定一次
    expect(Object.keys(JSON.parse(JSON.stringify(report)) as object)).toContain("rounds")
    // 无配对样本 ⇒ n=0 与三个 null（不是 0.00）
    const noOp = assembleGateReport({
      params: paramsOf(),
      evidence: derivationOf(),
      plans: { base: planRef("SAME00000001"), revised: planRef("SAME00000001") },
      noOp: true,
      pairs: [],
      baseSummary: null,
      revisedSummary: null,
      runs: { base: null, revised: null, configs: { base: null, revised: null } },
    })
    expect(noOp.rounds).toMatchObject({ n: 0, baseAvg: null, revisedAvg: null, diffAvg: null })
  })

  /** 既有「报告装配与渲染」fixture 的等价装配（8 局：base 全负 / revised 6 胜 2 平，逐局回合数全 6） */
  function assembleFixture(): PlanGateReport {
    const baseResults = ["l", "l", "l", "l", "l", "l", "l", "l"] as const
    const revisedResults = ["w", "w", "w", "w", "w", "w", "d", "d"] as const
    return assembleGateReport({
      params: paramsOf(),
      evidence: derivationOf(),
      plans: { base: planRef("BASE00000001"), revised: planRef("REVISED00001") },
      noOp: false,
      pairs: pairsOf(baseResults, revisedResults),
      baseSummary: summaryOf({ planId: "BASE00000001", results: baseResults }),
      revisedSummary: summaryOf({ planId: "REVISED00001", results: revisedResults }),
      runs: { base: "runs/base", revised: "runs/revised", configs: { base: null, revised: null } },
      warnings: ["w1"],
    })
  }

  it("渲染：新增一行 Δ平均回合数（有键 ⇒ 数值；旧产物无键 ⇒ n/a 且明说是旧产物）", () => {
    const md = renderPlanGateMarkdown(assembleFixture())
    // 既有 8 局 fixture 的逐局回合数全 6 ⇒ Δ = 0（是读数，不是 n/a）
    expect(md).toContain("- 配对 Δ 平均回合数 = 0.00（修订臂 − 基线臂；口径 = 逐种子回合差再平均，n=8；base/revised = 6.00/6.00）")
    // 多回合差 fixture ⇒ 行内出现带符号的数值
    const varied = renderPlanGateMarkdown(assembleGateReport({
      params: paramsOf(),
      evidence: derivationOf(),
      plans: { base: planRef("BASE00000001"), revised: planRef("REVISED00001") },
      noOp: false,
      pairs: seedPairsOf(
        gamesWithRounds(7000, ["w", "w"], [4, 6]),
        gamesWithRounds(7000, ["l", "l"], [7, 8]),
      ).pairs,
      baseSummary: null,
      revisedSummary: null,
      runs: { base: "runs/base", revised: "runs/revised", configs: { base: null, revised: null } },
    }))
    expect(varied).toContain("- 配对 Δ 平均回合数 = +2.50（修订臂 − 基线臂；口径 = 逐种子回合差再平均，n=2；base/revised = 5.00/7.50）")
    const legacy = JSON.parse(JSON.stringify(assembleFixture())) as PlanGateReport
    delete (legacy as { rounds?: unknown }).rounds
    const legacyMd = renderPlanGateMarkdown(legacy)
    expect(legacyMd).toContain("- 配对 Δ 平均回合数 = n/a")
    expect(legacyMd).toContain("本报告无 `rounds` 键（旧产物）")
    // 零修订（n=0）⇒ n/a，且不带"旧产物"字样（键在，只是没样本）
    const noOpMd = renderPlanGateMarkdown(assembleGateReport({
      params: paramsOf(),
      evidence: derivationOf(),
      plans: { base: planRef("SAME00000001"), revised: planRef("SAME00000001") },
      noOp: true,
      pairs: [],
      baseSummary: null,
      revisedSummary: null,
      runs: { base: null, revised: null, configs: { base: null, revised: null } },
    }))
    expect(noOpMd).toContain("- 配对 Δ 平均回合数 = n/a（修订臂 − 基线臂；口径 = 逐种子回合差再平均，n=0")
    expect(noOpMd).not.toContain("本报告无 `rounds` 键")
  })

  it("兼容：既有胜率读数与判据逐位不变（rounds 键不改 paired / verdict / 非配对读数）", () => {
    const report = assembleFixture()
    expect(report.paired.meanDiffPp).toBeCloseTo(87.5, 10)
    expect(report.verdict).toBe("adopt")
    expect(report.readings.base.deltaWR).toBeCloseTo(-1, 12)
    expect(report.rounds).toMatchObject({ n: 8, baseAvg: 6, revisedAvg: 6, diffAvg: 0 })
    // 守卫行增量口径说明（与 JSON 同源，读侧据此知道差分方式）
    expect(report.guards.join("\n")).toMatch(/配对回合数（`rounds`，增量键）/)
  })
})

// ── 默认值/口径护栏 ───────────────────────────────────────────────────

describe("plan-gate 默认值与口径护栏", () => {
  it("GATE_DEFAULTS 与 protocol-v3 的 stall 口径同源（0.5 / 0.9 / maxRounds 15）", () => {
    expect(GATE_DEFAULTS.alpha).toBe(0.05)
    expect(GATE_DEFAULTS.minEffect).toBe(0)
    expect(GATE_DEFAULTS.bootstrapReplicates).toBe(10000)
    expect(GATE_DEFAULTS.stall).toEqual({ drawRateThreshold: 0.5, roundCapRatio: 0.9, maxRounds: 15 })
  })

  it("GatePairedReading 的 method 块冻结估计器配置（可复跑）", () => {
    const pr: GatePairedReading = pairedReadingOf(pairsOf(["l", "w"], ["w", "l"]))
    expect(pr.method.ci).toBe("percentile-bootstrap")
    expect(pr.method.replicates).toBe(GATE_DEFAULTS.bootstrapReplicates)
    expect(pr.method.rngSeed).toBe(GATE_DEFAULTS.bootstrapSeed)
    // normalQuantile 是 protocol-v3 的近似实现（与硬编码 Z_ALPHA_95 差 ~1.6e-9）⇒ 容差 1e-7
    expect(pr.method.mde80Z).toBeCloseTo(1.959963984540054 + 0.8416212335729143, 7)
  })
})


// ── E2 / M11：自适应预算（按 CI 加局）──────────────────────────────────
// 口径：--games 是固定一次性预算（旧行为不变）；--games-max 是上限，实际局数由累计 CI 决定。
// 循环实现 runAdaptiveRounds 不读盘、不跑引擎（IO 经 runRound 注入），故这里用假对局直接验。
describe("E2 自适应预算：nextEscalationOf（停止条件）", () => {
  it("inconclusive 且还有余量 ⇒ 继续；nextGames 是**本轮新增**局数（按剩余预算夹紧）", () => {
    // 已跑 20、上限 60、每轮想加 20 ⇒ 下一轮跑 20（累计 40）
    expect(nextEscalationOf({ verdict: "inconclusive", consumed: 20, maxGames: 60, stepGames: 20 }))
      .toEqual({ continue: true, nextGames: 20 })
    // 剩余只剩 10 ⇒ 夹到 10（累计恰好 30，不超预算）
    expect(nextEscalationOf({ verdict: "inconclusive", consumed: 20, maxGames: 30, stepGames: 20 }))
      .toEqual({ continue: true, nextGames: 10 })
  })

  it("已到上限仍 inconclusive ⇒ max-games（不是 decided）；step 非法按 1 处理不空转", () => {
    expect(nextEscalationOf({ verdict: "inconclusive", consumed: 40, maxGames: 40, stepGames: 20 }))
      .toEqual({ continue: false, stoppedBy: "max-games" })
    // step 0 按 1 处理；剩余 1 ⇒ 跑 1 局（不空转、不超预算）
    expect(nextEscalationOf({ verdict: "inconclusive", consumed: 20, maxGames: 21, stepGames: 0 }))
      .toEqual({ continue: true, nextGames: 1 })
  })

  it("adopt / reject / no-op ⇒ decided（CI 已给结论，加局无意义）", () => {
    for (const verdict of ["adopt", "reject", "no-op"] as const) {
      expect(nextEscalationOf({ verdict, consumed: 20, maxGames: 100, stepGames: 20 }))
        .toEqual({ continue: false, stoppedBy: "decided" })
    }
  })
})

describe("E2 自适应预算：mergeSideSummaries（多轮合并口径）", () => {
  it("局数/胜负平相加、avgRounds 按局数加权、perGame 顺序拼接", () => {
    const merged = mergeSideSummaries([
      { planId: "p", games: 2, wins: 1, losses: 0, draws: 1, avgRounds: 10, perGame: [{ seed: 1, planSide: 0, winner: 1, rounds: 10, gameDir: "g1" }] },
      { planId: "p", games: 2, wins: 0, losses: 2, draws: 0, avgRounds: 20, perGame: [{ seed: 2, planSide: 1, winner: 0, rounds: 20, gameDir: "g2" }] },
    ])
    expect(merged).not.toBe(null)
    expect(merged!.games).toBe(4)
    expect(merged!.wins).toBe(1)
    expect(merged!.losses).toBe(2)
    expect(merged!.draws).toBe(1)
    expect(merged!.avgRounds).toBe(15)
    expect(merged!.perGame!.map((g) => g.seed)).toEqual([1, 2])
  })

  it("空输入 ⇒ null（不伪造 0 局读数）", () => {
    expect(mergeSideSummaries([])).toBe(null)
    expect(mergeSideSummaries([{ planId: "p", games: 0, wins: 0, losses: 0, draws: 0, avgRounds: 0 }])).toBe(null)
  })
})

describe("E2 自适应预算：runAdaptiveRounds（循环与停止）", () => {
  const planSideOf = (seed: number): 0 | 1 => (seed % 2 === 0 ? 0 : 1)
  const summaryOf = (seedBase: number, games: number) => ({
    planId: "p",
    games,
    wins: 0,
    losses: 0,
    draws: games,
    avgRounds: 10,
    perGame: Array.from({ length: games }, (_, i) => {
      const seed = seedBase + i
      return { seed, planSide: planSideOf(seed), winner: 1 as const, rounds: 10, gameDir: "game-" + String(i + 1) }
    }),
  })
  /**
   * 假一轮。profile 决定逐种子 Δ：
   * - "mixed"：Δ 交替 +1/−1（均值≈0、区间宽 ⇒ 三区判 inconclusive）；
   * - "positive"：Δ 恒 +1（区间下界 > 0 ⇒ adopt）；
   * - "tie"：两臂逐局相同（Δ 恒 0 ⇒ zero-difference 守卫 ⇒ inconclusive）。
   */
  const fakeRound = (profile: "mixed" | "positive" | "tie") =>
    async ({ round, games, seedBase }: { round: number; games: number; seedBase: number }) => {
      const baseGames = Array.from({ length: games }, (_, i) => {
        const seed = seedBase + i
        const planSide = planSideOf(seed)
        // mixed：偶数局 base 输、奇数局 base 赢；positive：base 恒输；tie：base 恒赢
        const baseWins = profile === "mixed" ? i % 2 === 1 : profile === "tie"
        const winner = (baseWins ? planSide : (planSide === 0 ? 1 : 0)) as 0 | 1
        return { seed, planSide, winner, rounds: 10 }
      })
      const revisedGames = Array.from({ length: games }, (_, i) => {
        const seed = seedBase + i
        const planSide = planSideOf(seed)
        const revisedWins = profile === "positive" ? true : profile === "tie" ? true : i % 2 === 0
        const winner = (revisedWins ? planSide : (planSide === 0 ? 1 : 0)) as 0 | 1
        return { seed, planSide, winner, rounds: 10 }
      })
      return {
        baseGames,
        revisedGames,
        baseSummary: summaryOf(seedBase, games),
        revisedSummary: summaryOf(seedBase, games),
        round,
      }
    }

  it("固定模式（maxGames=null）⇒ 只跑一轮且不产出 escalation（旧报告形状不变）", async () => {
    const calls: Array<{ round: number; games: number; seedBase: number }> = []
    const runRound = fakeRound("positive")
    const out = await runAdaptiveRounds({
      minGames: 4,
      maxGames: null,
      stepGames: null,
      seedBase: 1000,
      alpha: 0.05,
      minEffect: 0,
      replicates: 200,
      rngSeed: 7,
      stall: { ...GATE_DEFAULTS.stall },
      runRound: async (spec) => { calls.push(spec); return runRound(spec) },
    })
    expect(calls).toHaveLength(1)
    expect(out.escalation).toBeUndefined()
    expect(out.rounds).toHaveLength(1)
    expect(out.pairs).toHaveLength(4)
  })

  it("自适应：首轮 inconclusive ⇒ 加局；次轮判定后即停（stoppedBy=decided，累计口径）", async () => {
    const calls: Array<{ round: number; games: number; seedBase: number }> = []
    const out = await runAdaptiveRounds({
      minGames: 4,
      maxGames: 64,
      stepGames: 20,
      seedBase: 5_000_000,
      alpha: 0.05,
      minEffect: 0,
      replicates: 400,
      rngSeed: 7,
      stall: { ...GATE_DEFAULTS.stall },
      runRound: async (spec) => {
        calls.push(spec)
        return fakeRound(calls.length === 1 ? "mixed" : "positive")(spec)
      },
    })
    // 首轮必须真 inconclusive（混合差分、区间跨 0）——否则这条测试就没验到"加局"
    expect(out.rounds[0]!.verdict).toBe("inconclusive")
    expect(calls.length).toBeGreaterThan(1)
    const firstMaxSeed = Math.max(...Array.from({ length: calls[0]!.games }, (_, i) => calls[0]!.seedBase + i))
    expect(calls[1]!.seedBase).toBe(firstMaxSeed + 1)
    const es = out.escalation!
    expect(es.policy).toBe("ci-until-decided")
    expect(es.stoppedBy).toBe("decided")
    expect(es.totalGames).toBe(calls.reduce((acc, c) => acc + c.games, 0))
    expect(es.totalPairs).toBe(out.pairs.length)
    expect(es.rounds[es.rounds.length - 1]!.verdict).not.toBe("inconclusive")
    expect(es.rounds[es.rounds.length - 1]!.stop).toBe("decided")
    expect(es.rounds[0]!.stop).toBe(null)
  })

  it("自适应：一直 inconclusive ⇒ 到上限停、记 max-games（不读成'不升'）", async () => {
    const out = await runAdaptiveRounds({
      minGames: 4,
      maxGames: 8,
      stepGames: 4,
      seedBase: 9_000_000,
      alpha: 0.05,
      minEffect: 0,
      replicates: 200,
      rngSeed: 7,
      stall: { ...GATE_DEFAULTS.stall },
      runRound: fakeRound("tie"),
    })
    expect(out.rounds).toHaveLength(2)
    expect(out.escalation!.stoppedBy).toBe("max-games")
    expect(out.escalation!.totalGames).toBe(8)
    expect(out.escalation!.rounds.map((r) => r.verdict)).toEqual(["inconclusive", "inconclusive"])
  })

  it("跨轮 seed 重叠 ⇒ fail-fast（不静默丢样本）", async () => {
    const runRound = fakeRound("tie")
    await expect(runAdaptiveRounds({
      minGames: 4,
      maxGames: 8,
      stepGames: 4,
      // 故意让"下一轮 seedBase"被忽略：用一个恒定 seed 的假实现模拟重叠
      seedBase: 1,
      alpha: 0.05,
      minEffect: 0,
      replicates: 100,
      rngSeed: 7,
      stall: { ...GATE_DEFAULTS.stall },
      // 每轮都产出同一 (seed, side) 的行 ⇒ 第二轮的 seed 与第一轮重叠（同 seed 同座次重复出现）。
      // 注意：同 seed **不同座次** 现在是合法的（seatPairs 批每 seed 两局），所以这里必须复用同一座次。
      runRound: async (spec) => {
        const fixed = await runRound({ ...spec, seedBase: 1_000 })
        const pin = (g: { planSide: 0 | 1 }) => ({ seed: 1_000, planSide: g.planSide })
        return {
          ...fixed,
          baseGames: fixed.baseGames.map((g) => ({ ...g, ...pin(g) })),
          revisedGames: fixed.revisedGames.map((g) => ({ ...g, ...pin(g) })),
        }
      },
    })).rejects.toThrow(/逐种子配对不成立/)
  })
})
