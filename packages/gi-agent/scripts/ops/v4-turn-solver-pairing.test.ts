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
 * v4-turn-solver-pairing 的纯函数测试：不跑引擎、不读盘、不联网。
 *
 * 覆盖 driver 里所有会决定结论的判定：配对矩阵的交替顺序、种子命名空间、区间与检验、
 * 归因聚合、诚实性判定、费用外推、已披露案例的失误形态识别与对照分类。
 */

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { TURN_SOLVER_VERSION } from "../../src/runtime/plan-oneshot/evolution/turn-solver-config.js"
import {
  CONTROL_MECHANISMS,
  DEV_SEED_POOL,
  FOUR_ARMS,
  DISCLOSED_CASE,
  FROZEN_COMBO,
  REFERENCE_OPPONENTS,
  TIMING_CALIBRATION,
  V3_COST_REFERENCE,
  WARMUP_SEEDS,
  armExecutionOrderOf,
  armSolverIdentitiesOf,
  assertSingleSeatSupported,
  attributionOf,
  buildRunMatrix,
  buildReport,
  classifyComparison,
  comparabilityOf,
  decisionDigestOf,
  decisionFingerprintOf,
  devSeedsOf,
  estimateFourArmCost,
  evaluateMechanism,
  matchupIdentityErrors,
  mechanismVerdictOf,
  pairingArmsOf,
  pairingBatchConfigOf,
  RUNTIME_SOURCE_FILES,
  looksAlreadyRun,
  opportunityKeyOf,
  writeRuntimeSourceManifest,
  mayWriteRuntimeSourceManifest,
  runtimeSourceManifestOf,
  estimateMachineSeconds,
  findDisclosedMistake,
  frozenIdentityErrors,
  firstDivergenceOf,
  gameIdOf,
  mcnemarExactTwoSided,
  outcomeOf,
  pairIdOf,
  pairedClusterBootstrap,
  parseArgs,
  preregHashOf,
  preregOf,
  seedNamespaceErrors,
  solverConfigErrors,
  validateRunMatrix,
  wilson95,
  type LoadedGame,
  type MechanismReading,
  type TraceEntryView,
} from "./v4-turn-solver-pairing.js"

const ARMS = pairingArmsOf()

function entry(overrides: Partial<TraceEntryView> = {}): TraceEntryView {
  return {
    seq: 0,
    round: 1,
    turn: 0,
    method: "action",
    actionCase: "useSkill",
    diceSpent: 3,
    ruleScope: "global",
    rulePriority: 10,
    ruleReason: "reason",
    layer: "general",
    intentId: null,
    solverDecision: null,
    solverVersion: null,
    solverIntentId: null,
    solverLayer: null,
    solverGuardBlocks: 0,
    solverGuardPasses: 0,
    solverProofStatus: null,
    solverGuards: [],
    actionKey: "action",
    proposedByKey: "{}",
    stateKey: "state",
    ...overrides,
  }
}

function game(overrides: Partial<LoadedGame> = {}): LoadedGame {
  return {
    gameId: gameIdOf(1, 0),
    seed: 1,
    planSide: 0,
    winner: 0,
    rounds: 5,
    tracePath: "trace.json",
    entries: [],
    attribution: {
      solverEntries: 0,
      solverTakeovers: 0,
      solverGuardBlocks: 0,
      solverGuardPasses: 0,
      solverInterventions: 0,
      byDecision: {},
      takeoverTargets: [],
    },
    digest: "digest",
    ...overrides,
  }
}

describe("配对矩阵", () => {
  it("偶数序号先关闭臂，奇数序号先开启臂", () => {
    expect(armExecutionOrderOf(0, ARMS)).toEqual(["solver-off", "solver-on"])
    expect(armExecutionOrderOf(1, ARMS)).toEqual(["solver-on", "solver-off"])
    expect(armExecutionOrderOf(2, ARMS)).toEqual(["solver-off", "solver-on"])
  })

  it("矩阵顺序与交替规则一致，且同一配对单元覆盖两个臂", () => {
    const calls = buildRunMatrix({
      arms: ARMS,
      opponents: [{ id: "train" }, { id: "pub-a" }],
      seeds: [101, 102, 103],
      warmupSeeds: [900],
    })
    const measured = calls.filter((call) => call.phase === "measured")
    expect(measured).toHaveLength(2 * 3 * 2)
    for (const opponentId of ["train", "pub-a"]) {
      const forOpponent = measured.filter((call) => call.opponentId === opponentId)
      const order0 = forOpponent.filter((call) => call.order === 0).map((call) => call.armId)
      const order1 = forOpponent.filter((call) => call.order === 1).map((call) => call.armId)
      expect(order0).toEqual(["solver-off", "solver-on"])
      expect(order1).toEqual(["solver-on", "solver-off"])
    }
    expect(validateRunMatrix(calls, ARMS)).toEqual([])
  })

  it("暖机配对单独成组，且每个对手每臂各一个", () => {
    const calls = buildRunMatrix({
      arms: ARMS,
      opponents: [{ id: "train" }, { id: "pub-a" }],
      seeds: [101],
      warmupSeeds: [900],
    })
    const warmup = calls.filter((call) => call.phase === "warmup")
    expect(warmup).toHaveLength(4)
    expect(new Set(warmup.map((call) => call.seed))).toEqual(new Set([900]))
  })

  it("配对单元 ID 与逐局 ID 不含时间戳，同输入恒等", () => {
    expect(pairIdOf("measured", "solver-on", "pub-a", 123)).toBe("measured-solver-on-pub-a-s123")
    expect(gameIdOf(123, 1)).toBe("game-123-side1")
    const a = buildRunMatrix({ arms: ARMS, opponents: [{ id: "train" }], seeds: [5], warmupSeeds: [6] })
    const b = buildRunMatrix({ arms: ARMS, opponents: [{ id: "train" }], seeds: [5], warmupSeeds: [6] })
    expect(a.map((call) => call.id)).toEqual(b.map((call) => call.id))
  })

  it("矩阵校验能发现臂数缺少与顺序错误", () => {
    const calls = buildRunMatrix({ arms: ARMS, opponents: [{ id: "train" }], seeds: [1], warmupSeeds: [2] })
    const withoutOn = calls.filter((call) => !(call.phase === "measured" && call.armId === "solver-on"))
    expect(validateRunMatrix(withoutOn, ARMS).join("\n")).toContain("臂数")
  })
})

describe("种子命名空间", () => {
  it("开发种子不与任何已用命名空间重叠", () => {
    expect(seedNamespaceErrors([...devSeedsOf(), ...WARMUP_SEEDS])).toEqual([])
  })

  it("封存池 H 的种子被拒绝", () => {
    const errors = seedNamespaceErrors([352858113])
    expect(errors.join("\n")).toContain("H")
  })

  it("重复种子与非整数被拒绝", () => {
    expect(seedNamespaceErrors([DEV_SEED_POOL.base, DEV_SEED_POOL.base]).join("\n")).toContain("重复")
    expect(seedNamespaceErrors([1.5]).join("\n")).toContain("安全整数")
  })

  it("开发种子数量与冻结规模一致", () => {
    expect(devSeedsOf()).toHaveLength(DEV_SEED_POOL.size)
    expect(devSeedsOf()[0]).toBe(DEV_SEED_POOL.base)
  })
})

describe("区间与检验", () => {
  it("Wilson 区间覆盖点估计并在 0..1 内", () => {
    const interval = wilson95(28, 48)
    expect(interval).not.toBeNull()
    expect(interval!.low).toBeLessThan(28 / 48)
    expect(interval!.high).toBeGreaterThan(28 / 48)
    expect(interval!.low).toBeGreaterThanOrEqual(0)
    expect(interval!.high).toBeLessThanOrEqual(1)
  })

  it("没有样本时返回 null 而不是 0", () => {
    expect(wilson95(0, 0)).toBeNull()
  })

  it("cluster bootstrap 同种子恒等，且区间包含均值", () => {
    const deltas = [1, 0, 1, 1, 0, 0.5, 1, 0]
    const a = pairedClusterBootstrap({ perClusterDelta: deltas, seed: 7 })
    const b = pairedClusterBootstrap({ perClusterDelta: deltas, seed: 7 })
    expect(a).toEqual(b)
    const mean = deltas.reduce((sum, value) => sum + value, 0) / deltas.length
    expect(a!.low).toBeLessThanOrEqual(mean)
    expect(a!.high).toBeGreaterThanOrEqual(mean)
  })

  it("一对座次少赢一局是 -50 个百分点，不是 -100", () => {
    const calls = buildRunMatrix({ arms: ARMS, opponents: [{ id: "train" }], seeds: [1], warmupSeeds: [] }).filter(c => c.phase === "measured")
    const report = buildReport({ arms: ARMS, preregHash: "test", generatedAt: "test", audit: { errors: [], warnings: [] },
      results: calls.map(call => ({ call, outDir: "", wallMs: 0, perGameMs: 0, warnings: [], games: [
        game({ planSide: 0, winner: 0 }), game({ planSide: 1, winner: call.armId === "solver-off" ? 1 : 0 }),
      ] })) })
    expect(report.comparisons[0]).toMatchObject({ offScore: 2, onScore: 1, delta: -0.5 })
    expect(report.pooled.deltaMean).toBe(-0.5)
    expect(report.pooled.deltaInterval).toEqual({ low: -0.5, high: -0.5 })
  })

  it("配对差值为空时返回 null", () => {
    expect(pairedClusterBootstrap({ perClusterDelta: [] })).toBeNull()
  })

  it("McNemar 精确检验：完全一致时 p 为 1，全部偏向一侧时 p 很小", () => {
    expect(mcnemarExactTwoSided(0, 0)).toBeNull()
    expect(mcnemarExactTwoSided(5, 5)).toBeCloseTo(1, 6)
    const extreme = mcnemarExactTwoSided(8, 0)
    expect(extreme).not.toBeNull()
    expect(extreme!).toBeLessThan(0.01)
  })

  it("得分口径：胜 1、平 0.5、负 0", () => {
    expect(outcomeOf(game({ planSide: 0, winner: 0 }))).toBe("win")
    expect(outcomeOf(game({ planSide: 1, winner: 0 }))).toBe("loss")
    expect(outcomeOf(game({ planSide: 1, winner: null }))).toBe("draw")
  })
})

describe("归因与决策摘要", () => {
  it("改选动作算接管，只有否决也算干预", () => {
    const attribution = attributionOf([
      entry({ seq: 0, solverDecision: "rule_chain" }),
      entry({ seq: 1, solverDecision: "initiative", solverIntentId: "water_burst_race", solverLayer: "single:train" }),
      entry({ seq: 2 }),
      entry({ seq: 3, solverDecision: "rule_chain", solverGuardBlocks: 1 }),
    ])
    expect(attribution.solverEntries).toBe(3)
    expect(attribution.solverTakeovers).toBe(1)
    expect(attribution.solverGuardBlocks).toBe(1)
    expect(attribution.solverInterventions).toBe(2)
    expect(attribution.byDecision).toEqual({ rule_chain: 2, initiative: 1 })
    expect(attribution.takeoverTargets).toEqual([{ intentId: "water_burst_race", layer: "single:train" }])
  })

  it("allow 与 abstain 不算干预", () => {
    const attribution = attributionOf([
      entry({ seq: 0, solverDecision: "rule_chain", solverGuardPasses: 3 }),
    ])
    expect(attribution.solverGuardBlocks).toBe(0)
    expect(attribution.solverInterventions).toBe(0)
  })

  it("决策摘要对同一序列恒等，对改变了的动作不同", () => {
    const a = [entry({ seq: 0 }), entry({ seq: 1 })]
    const b = [entry({ seq: 0 }), entry({ seq: 1 })]
    const c = [entry({ seq: 0 }), entry({ seq: 1, actionKey: "different-action" })]
    expect(decisionDigestOf(a)).toBe(decisionDigestOf(b))
    expect(decisionDigestOf(a)).not.toBe(decisionDigestOf(c))
  })

  it("同动作不同归因不算分歧：规则、意图、求解器记录与状态指针之外的解释字段都剥离", () => {
    const plain = entry({ seq: 3, round: 1, actionKey: "useSkill:14072", stateKey: "sig-a" })
    const annotated = entry({
      seq: 3,
      round: 1,
      actionKey: "useSkill:14072",
      stateKey: "sig-a",
      // 这些都是记录或解释，不是行为
      ruleScope: "phase",
      rulePriority: 999,
      ruleReason: "另一条完全不同的理由文本",
      layer: "single:train",
      intentId: "some_other_intent",
      solverDecision: "rule_chain",
      solverIntentId: "initiative_intent",
      solverLayer: "general",
      solverProofStatus: "uncertified-view",
      solverGuardBlocks: 2,
      solverGuardPasses: 5,
      solverGuards: [{ cardDefId: 330002, decision: "abstain", candidateIndex: 3, proposedByKey: "{}" }],
    })
    expect(decisionFingerprintOf(plain)).toBe(decisionFingerprintOf(annotated))
    expect(decisionDigestOf([plain])).toBe(decisionDigestOf([annotated]))
    expect(firstDivergenceOf([plain], [annotated])).toBeNull()
  })

  it("同动作不同归因时，前面几轮仍判可比（回归：误报 diverged-before-opportunity）", () => {
    // 两臂前 3 个决策点动作完全相同，只有归因与求解器记录不同
    const off = [
      entry({ seq: 0, round: 1, actionKey: "switchHands" }),
      entry({ seq: 1, round: 1, actionKey: "chooseActive:1407" }),
      entry({ seq: 2, round: 1, actionKey: "rerollDice" }),
    ]
    const on = [
      entry({ seq: 0, round: 1, actionKey: "switchHands", rulePriority: 7, solverProofStatus: "uncertified-view" }),
      entry({ seq: 1, round: 1, actionKey: "chooseActive:1407", intentId: "x", solverDecision: "rule_chain" }),
      entry({ seq: 2, round: 1, actionKey: "rerollDice", solverGuardPasses: 4 }),
    ]
    const divergence = firstDivergenceOf(off, on)
    expect(divergence).toBeNull()

    const reading = { id: "m", kind: "mistake" as const, round: 2, opportunities: 1, occurrences: 1,
      settled: null, status: "observed" as const, opportunityKeys: ["seq:13"], evidence: [] }
    const other = { ...reading, opportunityKeys: ["seq:13"] }
    const comparability = comparabilityOf({
      mechanismRound: 2,
      offStatus: reading.status,
      onStatus: other.status,
      firstDivergenceSeq: divergence,
      divergenceRound: null,
      offOpportunityKeys: reading.opportunityKeys,
      onOpportunityKeys: other.opportunityKeys,
    })
    expect(comparability).toBe("same-opportunity")
  })

  it("动作参数或骰支付不同就是真分歧", () => {
    const base = entry({ seq: 1, actionKey: "playCard:330002", stateKey: "s" })
    expect(firstDivergenceOf([base], [entry({ seq: 1, actionKey: "playCard:331802", stateKey: "s" })])).toBe(1)
    expect(firstDivergenceOf([base], [entry({ seq: 1, actionKey: "playCard:330002", stateKey: "s2" })])).toBe(1)
  })

  it("首个分歧序号能定位到改变的那一条；长度不同也算分歧", () => {
    const a = [entry({ seq: 0 }), entry({ seq: 1 }), entry({ seq: 2 })]
    const b = [entry({ seq: 0 }), entry({ seq: 1 }), entry({ seq: 2, actionKey: "other" })]
    expect(firstDivergenceOf(a, b)).toBe(2)
    expect(firstDivergenceOf(a, a)).toBeNull()
    expect(firstDivergenceOf([entry({ seq: 0 })], [entry({ seq: 0 }), entry({ seq: 1 })])).toBe(1)
  })
})

describe("诚实性判定", () => {
  it("求解器一次没接管时判为不可判定，且说明里不出现收益结论", () => {
    const classification = classifyComparison({
      solverInterventions: 0,
      solverTakeovers: 0,
      solverGuardBlocks: 0,
      pairedClusters: 12,
      armsPresent: ["solver-off", "solver-on"],
      expectedArms: ["solver-off", "solver-on"],
    })
    expect(classification.verdict).toBe("inconclusive-solver-inactive")
    expect(classification.statement).toContain("不能归因于求解器")
    expect(classification.statement).toContain("零误差")
  })

  it("有接管且有配对时判为可比", () => {
    const classification = classifyComparison({
      solverInterventions: 3,
      solverTakeovers: 2,
      solverGuardBlocks: 1,
      pairedClusters: 12,
      armsPresent: ["solver-off", "solver-on"],
      expectedArms: ["solver-off", "solver-on"],
    })
    expect(classification.verdict).toBe("comparable")
  })

  it("缺臂或没有配对时不冒充结论", () => {
    expect(classifyComparison({
      solverInterventions: 5,
      solverTakeovers: 5,
      solverGuardBlocks: 0,
      pairedClusters: 3,
      armsPresent: ["solver-off"],
      expectedArms: ["solver-off", "solver-on"],
    }).verdict).toBe("inconclusive-missing-arm")
    expect(classifyComparison({
      solverInterventions: 5,
      solverTakeovers: 5,
      solverGuardBlocks: 0,
      pairedClusters: 0,
      armsPresent: ["solver-off", "solver-on"],
      expectedArms: ["solver-off", "solver-on"],
    }).verdict).toBe("inconclusive-no-pairs")
  })
})

describe("已披露路径的三种机制", () => {
  const r1 = CONTROL_MECHANISMS.find((m) => m.round === 1)!
  const r2 = CONTROL_MECHANISMS.find((m) => m.round === 2)!
  const r4 = CONTROL_MECHANISMS.find((m) => m.round === 4)!

  it("三个机制各自绑定轮次与类型，第三个是负对照", () => {
    expect(r1.kind).toBe("mistake")
    expect(r2.kind).toBe("mistake")
    expect(r4.kind).toBe("negative-control")
    expect(CONTROL_MECHANISMS).toHaveLength(3)
  })

  it("R1：产骰牌后立刻结束计入命中，机会数按打出次数计", () => {
    const entries = [
      entry({ seq: 8, round: 1, actionCase: "useSkill" }),
      entry({ seq: 9, round: 1, actionCase: "playCard", cardDefId: 330002 }),
      entry({ seq: 10, round: 1, actionCase: "declareEnd" }),
    ]
    const reading = evaluateMechanism(entries, r1)
    expect(reading.opportunities).toBe(1)
    expect(reading.occurrences).toBe(1)
    expect(reading.status).toBe("observed")
    expect(reading.evidence[0]!.seq).toBe(9)
  })

  it("R1：产骰牌之后没有立刻结束时不算命中", () => {
    const entries = [
      entry({ seq: 9, round: 1, actionCase: "playCard", cardDefId: 330002 }),
      entry({ seq: 10, round: 1, actionCase: "useSkill" }),
    ]
    const reading = evaluateMechanism(entries, r1)
    expect(reading.opportunities).toBe(1)
    expect(reading.occurrences).toBe(0)
    expect(reading.status).toBe("not-observed")
  })

  it("R1：没打出该牌时机会条件不成立，不能算已纠正", () => {
    const reading = evaluateMechanism([entry({ round: 1 })], r1)
    expect(reading.opportunities).toBe(0)
    expect(reading.status).toBe("opportunity-absent")
  })

  it("R2：意图激活时仍选雷神普攻计入命中，分母是该意图的决策点数", () => {
    const entries = [
      entry({ seq: 12, round: 2, intentId: null, skillDefId: 14073 }),
      entry({ seq: 13, round: 2, intentId: "water_burst_race", skillDefId: 14071 }),
      entry({ seq: 14, round: 2, intentId: "water_burst_race", skillDefId: 14072 }),
    ]
    const reading = evaluateMechanism(entries, r2)
    expect(reading.opportunities).toBe(2)
    expect(reading.occurrences).toBe(1)
    expect(reading.evidence[0]!.seq).toBe(13)
  })

  it("R2：意图激活但换了别的技能时不算命中", () => {
    const entries = [entry({ seq: 13, round: 2, intentId: "water_burst_race", skillDefId: 11073 })]
    const reading = evaluateMechanism(entries, r2)
    expect(reading.opportunities).toBe(1)
    expect(reading.occurrences).toBe(0)
  })

  it("R4 负对照：延后投资在后续轮次兑付时不算失误", () => {
    const entries = [
      entry({ seq: 29, round: 4, actionCase: "playCard", cardDefId: 331802 }),
      entry({ seq: 34, round: 5, actionCase: "useSkill", skillDefId: 11073 }),
    ]
    const reading = evaluateMechanism(entries, r4)
    expect(reading.opportunities).toBe(1)
    expect(reading.settled).toBe(true)
    expect(reading.status).toBe("observed")
  })

  it("R4 负对照：后续轮次没有兑付时不记兑付", () => {
    const entries = [
      entry({ seq: 29, round: 4, actionCase: "playCard", cardDefId: 331802 }),
      entry({ seq: 34, round: 5, actionCase: "useSkill", skillDefId: 14071 }),
    ]
    const reading = evaluateMechanism(entries, r4)
    expect(reading.settled).toBe(false)
    expect(reading.status).toBe("not-observed")
  })
})

describe("两臂对照的可比性与结论", () => {
  const offObserved: MechanismReading = {
    id: "m", kind: "mistake", round: 2, opportunities: 1, occurrences: 1, settled: null,
    status: "observed", evidence: [],
  }
  const offAbsent: MechanismReading = {
    id: "m", kind: "mistake", round: 2, opportunities: 0, occurrences: 0, settled: null,
    status: "opportunity-absent", evidence: [],
  }
  const onClean: MechanismReading = {
    id: "m", kind: "mistake", round: 2, opportunities: 1, occurrences: 0, settled: null,
    status: "not-observed", evidence: [],
  }

  it("更早的分歧判为不在同一机会条件", () => {
    expect(comparabilityOf({
      mechanismRound: 4, offStatus: "observed", onStatus: "not-observed",
      firstDivergenceSeq: 12, divergenceRound: 2,
    })).toBe("diverged-before-opportunity")
  })

  it("同一回合之后的分歧仍算同一机会条件", () => {
    expect(comparabilityOf({
      mechanismRound: 2, offStatus: "observed", onStatus: "not-observed",
      firstDivergenceSeq: 13, divergenceRound: 2,
    })).toBe("same-opportunity")
  })

  it("机会条件缺失或臂缺失都不冒充可比", () => {
    expect(comparabilityOf({
      mechanismRound: 1, offStatus: "opportunity-absent", onStatus: "not-observed",
      firstDivergenceSeq: null, divergenceRound: null,
    })).toBe("opportunity-absent")
    expect(comparabilityOf({
      mechanismRound: 1, offStatus: "missing", onStatus: "not-observed",
      firstDivergenceSeq: null, divergenceRound: null,
    })).toBe("missing-arm")
  })

  it("关闭臂复现、开启臂未复现时只写有证据的行为改变", () => {
    const verdict = mechanismVerdictOf({
      kind: "mistake", round: 2, off: offObserved, on: onClean, comparability: "same-opportunity",
    })
    expect(verdict.statement).toContain("有证据的行为改变")
    expect(verdict.statement).toContain("仍需专项规格测试")
  })

  it("两臂都复现时不得写成已修复", () => {
    const verdict = mechanismVerdictOf({
      kind: "mistake", round: 2, off: offObserved, on: offObserved, comparability: "same-opportunity",
    })
    expect(verdict.statement).toContain("不得记为已修复")
  })

  it("机会条件不成立时不宣称纠正", () => {
    const verdict = mechanismVerdictOf({
      kind: "mistake", round: 2, off: offAbsent, on: onClean, comparability: "opportunity-absent",
    })
    expect(verdict.statement).toContain("不宣称纠正")
  })

  it("负对照两臂都兑付时明确写出不该拦截", () => {
    const settled: MechanismReading = {
      id: "n", kind: "negative-control", round: 4, opportunities: 1, occurrences: 1, settled: true,
      status: "observed", evidence: [],
    }
    const verdict = mechanismVerdictOf({
      kind: "negative-control", round: 4, off: settled, on: settled, comparability: "same-opportunity",
    })
    expect(verdict.statement).toContain("不是失误")
    expect(verdict.statement).toContain("误杀")
  })
})

describe("对照只跑单一座次", () => {
  it("单座次形态是 1 局、不成对、不交替", () => {
    const config = pairingBatchConfigOf({
      portfolio: { general: {} } as never,
      opponentPlan: {} as never,
      opponentDeckCode: "x",
      seed: 352858113,
      gameVersion: "v4.0.0" as never,
      outDir: "/tmp/x",
      turnSolver: undefined,
      seatMode: "single",
    })
    expect(config.games).toBe(1)
    expect(config.seatPairs).toBe(false)
    expect(config.alternateFirstPlayer).toBe(false)
    expect(config.seeds).toEqual([352858113])
  })

  it("读数形态仍是两座次成对", () => {
    const config = pairingBatchConfigOf({
      portfolio: { general: {} } as never,
      opponentPlan: {} as never,
      opponentDeckCode: "x",
      seed: 7,
      gameVersion: "v4.0.0" as never,
      outDir: "/tmp/y",
      turnSolver: undefined,
      seatMode: "pair",
    })
    expect(config.games).toBe(2)
    expect(config.seatPairs).toBe(true)
  })

  it("单局形态无法表达 side1，直接报错而不是多开一局", () => {
    expect(() => assertSingleSeatSupported(0)).not.toThrow()
    expect(() => assertSingleSeatSupported(1)).toThrow(/多开/)
  })

  it("已披露案例的座次是 side0，与单局形态相容", () => {
    expect(DISCLOSED_CASE.planSide).toBe(0)
    expect(() => assertSingleSeatSupported(DISCLOSED_CASE.planSide)).not.toThrow()
  })

  it("matchup 身份四项都核对，任一项不符即报错", () => {
    const expected = {
      seed: DISCLOSED_CASE.seed, planSide: DISCLOSED_CASE.planSide,
      routing: DISCLOSED_CASE.expectedRouting, executedPlanId: DISCLOSED_CASE.expectedExecutedPlanId,
    }
    expect(matchupIdentityErrors({ expected, actual: { ...expected } })).toEqual([])
    expect(matchupIdentityErrors({ expected, actual: { ...expected, seed: 1 } }).join("\n")).toContain("种子")
    expect(matchupIdentityErrors({ expected, actual: { ...expected, planSide: 1 } }).join("\n")).toContain("座次")
    expect(matchupIdentityErrors({ expected, actual: { ...expected, routing: "general-only" } }).join("\n")).toContain("路由")
    expect(matchupIdentityErrors({ expected, actual: { ...expected, executedPlanId: "0" } }).join("\n")).toContain("计划")
  })
})

describe("费用外推", () => {
  it("同规模下外推等于参考臂的实测结算额", () => {
    const reference = V3_COST_REFERENCE.arms["v3-me-mental"]
    const estimate = estimateFourArmCost({
      gamesUpperBoundPerArm: reference.games,
      hardCapCnyPerArm: reference.hardCapCny,
      baseReferenceArm: "v3-me-mental",
    })
    for (const arm of estimate.arms) {
      expect(arm.projectionSettledCny).toBeCloseTo(reference.cnySettled, 6)
      expect(arm.projectionCommittedCny).toBeCloseTo(reference.cnyCommitted, 6)
    }
    expect(estimate.total.projectionSettledCny).toBeCloseTo(reference.cnySettled * FOUR_ARMS.length, 4)
  })

  it("默认按四臂等预算给出，总额等于四倍单臂", () => {
    const estimate = estimateFourArmCost()
    expect(estimate.arms).toHaveLength(FOUR_ARMS.length)
    expect(estimate.total.hardCapCny).toBe(estimate.arms[0]!.hardCapCny * FOUR_ARMS.length)
    expect(estimate.total.gamesUpperBound).toBe(estimate.arms[0]!.gamesUpperBound * FOUR_ARMS.length)
  })

  it("外推说明写明是量级参考而不是预测", () => {
    const estimate = estimateFourArmCost()
    expect(estimate.notes.join("\n")).toContain("不是本轮预测")
    expect(estimate.notes.join("\n")).toContain("不含任何已发生支出")
    expect(estimate.reference.source).toContain("2026-12-06-v3-v3-me-multigen-crn32-formal-experiment")
  })

  it("未知参考臂直接报错，不回退到别的臂", () => {
    expect(() => estimateFourArmCost({ baseReferenceArm: "no-such-arm" })).toThrow()
  })
})

describe("天线参数", () => {
  it("默认 dry-run，且种子数下限为 2", () => {
    expect(parseArgs([])).toMatchObject({ mode: "dry-run", seeds: 8 })
    expect(() => parseArgs(["--seeds", "1"])).toThrow()
    expect(() => parseArgs(["--seeds", String(DEV_SEED_POOL.size + 1)])).toThrow()
  })

  it("未知旗标报错，不做静默忽略", () => {
    expect(() => parseArgs(["--nope"])).toThrow()
  })

  it("allow-unresolved-identity 只允许 dry-run", () => {
    expect(parseArgs(["--dry-run", "--allow-unresolved-identity"]).allowUnresolvedIdentity).toBe(true)
    expect(() => parseArgs(["--execute", "--allow-unresolved-identity"])).toThrow()
  })

  it("执行模式必须显式给出 approve", () => {
    expect(parseArgs(["--execute", "--approve", "abcdef0123456789"]).approve).toBe("abcdef0123456789")
  })
})

describe("运行时源清单的写入顺序", () => {
  it("登记预览斩杀与认证元数据的生产路径（相对 gi-agent）", () => {
    expect(RUNTIME_SOURCE_FILES.map((file) => file.path)).toEqual(expect.arrayContaining([
      "src/runtime/plan-oneshot/tactical-preview-lethal.ts",
      "../core/src/base/skill.ts",
      "../core/src/builder/skill.ts",
      "../core/src/builder/card.ts",
    ]))
  })

  const manifestStub = {
    schema: "v4-pairing-runtime-source-manifest/1" as const,
    createdAt: "t",
    nodeVersion: "v-test",
    files: [{ group: "driver", path: "scripts/ops/v4-turn-solver-pairing.ts", sha256: "a".repeat(64) }],
    missing: [],
    manifestHash: "b".repeat(64),
    note: "stub",
  }
  const collectStub = async (): Promise<typeof manifestStub> => manifestStub

  function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
    const dir = mkdtempSync(join(tmpdir(), "v4-pairing-"))
    return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }))
  }

  it("新目录在没有任何产物时写入，写完后目录里才有清单", async () => {
    await withTempDir(async (dir) => {
      expect(looksAlreadyRun(dir)).toBe(false)
      const written: string[] = []
      const result = await writeRuntimeSourceManifest({
        giRoot: dir,
        outRoot: dir,
        collect: collectStub,
        write: async (path) => { written.push(path) },
      })
      expect(result.written).toBe(true)
      expect(written).toEqual([join(dir, "runtime-source-manifest.json")])
    })
  })

  it("已有 report.json 的目录拒绝写入（不回填已跑的批次）", async () => {
    await withTempDir(async (dir) => {
      writeFileSync(join(dir, "report.json"), "{}")
      expect(looksAlreadyRun(dir)).toBe(true)
      const result = await writeRuntimeSourceManifest({
        giRoot: dir, outRoot: dir, collect: collectStub, write: async () => {},
      })
      expect(result.written).toBe(false)
      expect(result.reason).toContain("不回填")
    })
  })

  it("已有 cells 或 control/comparison.json 的目录同样拒绝", async () => {
    await withTempDir(async (dir) => {
      mkdirSync(join(dir, "cells"))
      const first = await writeRuntimeSourceManifest({ giRoot: dir, outRoot: dir, collect: collectStub, write: async () => {} })
      expect(first.written).toBe(false)
    })
    await withTempDir(async (dir) => {
      mkdirSync(join(dir, "control"))
      writeFileSync(join(dir, "control", "comparison.json"), "{}")
      const second = await writeRuntimeSourceManifest({ giRoot: dir, outRoot: dir, collect: collectStub, write: async () => {} })
      expect(second.written).toBe(false)
    })
  })

  it("pass1 目录一律拒绝，即使还是空的", async () => {
    await withTempDir(async (dir) => {
      const pass1 = join(dir, "v4-offline-integration-pass1")
      mkdirSync(pass1)
      const result = await writeRuntimeSourceManifest({
        giRoot: dir, outRoot: pass1, collect: collectStub, write: async () => {},
      })
      expect(result.written).toBe(false)
      expect(result.reason).toContain("pass1")
    })
  })

  it("只写一次：写完清单后同一目录再写会被产物检测挡住", async () => {
    await withTempDir(async (dir) => {
      const first = await writeRuntimeSourceManifest({
        giRoot: dir, outRoot: dir,
        collect: collectStub,
        write: async (path) => { writeFileSync(path, "{}") },
      })
      expect(first.written).toBe(true)
      // 模拟跑完之后目录里出现产物
      writeFileSync(join(dir, "report.json"), "{}")
      const second = await writeRuntimeSourceManifest({ giRoot: dir, outRoot: dir, collect: collectStub, write: async () => {} })
      expect(second.written).toBe(false)
    })
  })
})

describe("机会身份：打出与否决必须能配对", () => {
  const entryWith = (overrides: Partial<TraceEntryView>) => entry({ seq: 9, round: 1, stateKey: "sig-9", ...overrides })
  const attr = '{"layer":"general","priority":19,"scope":"global"}'

  it("同一公开状态与同一归因下，打出与否决得到同一个键", () => {
    const played = opportunityKeyOf(entryWith({ proposedByKey: attr }), attr)
    const blocked = opportunityKeyOf(entryWith({ proposedByKey: attr }), attr)
    expect(played).toBe(blocked)
    expect(played).toContain("state:sig-9")
  })

  it("键不含候选序号与决策结果，因此 played 与 block 不会被这两项拆开", () => {
    const a = opportunityKeyOf(entryWith({ proposedByKey: attr }), attr)
    const b = opportunityKeyOf(entryWith({ proposedByKey: attr }), attr)
    expect(a).toBe(b)
    expect(a).not.toContain("candidate")
  })

  it("归因不同即不同机会", () => {
    const a = opportunityKeyOf(entryWith({ proposedByKey: attr }), attr)
    const other = '{"layer":"single:train","priority":10,"scope":"global"}'
    const b = opportunityKeyOf(entryWith({ proposedByKey: other }), other)
    expect(a).not.toBe(b)
  })

  it("没有状态哈希时退回条目序号，并在键里标明是退路", () => {
    const key = opportunityKeyOf(entryWith({ stateKey: null, proposedByKey: attr }), attr)
    expect(key).toContain("seq:9")
  })

  it("打出与否决两臂的机会键有交集 ⇒ same-opportunity", () => {
    const key = opportunityKeyOf(entryWith({ proposedByKey: attr }), attr)
    const reading = {
      id: "m", kind: "mistake" as const, round: 1, opportunities: 1, occurrences: 1,
      settled: null, status: "observed" as const, opportunityKeys: [key], evidence: [],
    }
    const comparability = comparabilityOf({
      mechanismRound: 2, offStatus: reading.status, onStatus: reading.status,
      firstDivergenceSeq: 3, divergenceRound: 1,
      offOpportunityKeys: [key], onOpportunityKeys: [key],
    })
    expect(comparability).toBe("same-opportunity")
  })
})

describe("动作参数必须进指纹", () => {
  it("mulligan 的 removedDefIds 与切人的 targetDefId 都算行为差异", () => {
    const a = entry({ seq: 0, actionKey: '{"actionCase":"switchHands","removedDefIds":[322001]}' })
    const b = entry({ seq: 0, actionKey: '{"actionCase":"switchHands","removedDefIds":[322002]}' })
    expect(firstDivergenceOf([a], [b])).toBe(0)
    const c = entry({ seq: 1, actionKey: '{"actionCase":"switchActive","targetDefId":1407}' })
    const d = entry({ seq: 1, actionKey: '{"actionCase":"switchActive","targetDefId":1107}' })
    expect(firstDivergenceOf([c], [d])).toBe(1)
  })

  it("自动选骰与目标不同也算行为差异", () => {
    const a = entry({ seq: 3, actionKey: '{"actionCase":"playCard","actionIdentity":{"autoSelectedDice":["omni"]}}' })
    const b = entry({ seq: 3, actionKey: '{"actionCase":"playCard","actionIdentity":{"autoSelectedDice":["electro"]}}' })
    expect(firstDivergenceOf([a], [b])).toBe(3)
  })

  it("rerollDice 的骰子序号不在 trace 里，差异只能靠下一条目的公共状态发现", () => {
    const same = entry({ seq: 2, actionKey: '{"actionCase":"rerollDice"}', stateKey: "s2" })
    const nextA = entry({ seq: 3, actionKey: "useSkill:14072", stateKey: "after-a" })
    const nextB = entry({ seq: 3, actionKey: "useSkill:14072", stateKey: "after-b" })
    expect(firstDivergenceOf([same, nextA], [same, nextB])).toBe(3)
  })
})

describe("冻结常量自检", () => {
  it("关闭臂不传求解器，开启臂采用当前算法与约定的展开预算", () => {
    expect(ARMS).toEqual([
      { id: "solver-off", turnSolver: undefined, expectBehaviorIdVersion: 3 },
      { id: "solver-on", turnSolver: { enabled: true, version: TURN_SOLVER_VERSION, maxDepth: 3, maxNodes: 64, maxBranches: 4 }, expectBehaviorIdVersion: 4 },
    ])
    expect(solverConfigErrors()).toEqual([])
  })

  it("开启臂按传入配置计算身份：预算变化必换 ID，退役的算法 1 不得冒用当前 ID", async () => {
    const layers = [{ route: "general", plan: { rules: [] } }]
    const arm = ARMS.find((candidate) => candidate.id === "solver-on")!
    const options = arm.turnSolver!
    const shallower = { ...arm, turnSolver: { ...options, maxDepth: options.maxDepth - 1 } }
    const retired = { ...arm, turnSolver: { ...options, version: 1 } }
    const current = await armSolverIdentitiesOf(layers, [arm])
    const changedBudget = await armSolverIdentitiesOf(layers, [shallower])
    expect(current.errors).toEqual([])
    expect(changedBudget.errors).toEqual([])
    expect(changedBudget.identities[0]!.behaviorId).not.toBe(current.identities[0]!.behaviorId)
    const invalid = await armSolverIdentitiesOf(layers, [retired])
    expect(invalid.identities).toEqual([])
    expect(invalid.errors.join("\n")).toContain("turnSolver.version")
  })

  it("冻结组合声明三份可执行层，且 general 是发布组合的主层", () => {
    expect(FROZEN_COMBO.general.planId).toBe("45cd5f2fc9b7")
    expect(FROZEN_COMBO.singles.map((single) => single.label)).toEqual(["train"])
    expect(FROZEN_COMBO.ratedHash).toMatch(/^[0-9a-f]{64}$/)
  })

  it("三个参照对手的牌组与计划哈希齐全", () => {
    expect(REFERENCE_OPPONENTS.map((opponent) => opponent.id)).toEqual(["train", "pub-a", "pub-b"])
    for (const opponent of REFERENCE_OPPONENTS) {
      expect(opponent.planSha256).toMatch(/^[0-9a-f]{64}$/)
      expect(opponent.deckCode.length).toBeGreaterThan(10)
    }
  })

  it("预注册哈希不含生成时间：同一组输入在任意时刻得到同一审批值", () => {
    const arms = [
      { armId: "solver-off", configCanonical: null, fingerprint: "f", behaviorIdVersion: 3 as const, behaviorId: "a" },
      { armId: "solver-on", configCanonical: null, fingerprint: "g", behaviorIdVersion: 4 as const, behaviorId: "b" },
    ]
    const early = preregOf({ seeds: devSeedsOf().slice(0, 2), arms, createdAt: "2026-12-10T00:00:00.000Z" })
    const late = preregOf({ seeds: devSeedsOf().slice(0, 2), arms, createdAt: "2026-12-31T23:59:59.000Z" })
    expect(preregHashOf(early)).toBe(preregHashOf(late))
    const other = preregOf({ seeds: devSeedsOf().slice(0, 3), arms, createdAt: "2026-12-10T00:00:00.000Z" })
    expect(preregHashOf(other)).not.toBe(preregHashOf(early))
  })

  it("冻结记录的三个身份互不相同，不能混用", () => {
    expect(FROZEN_COMBO.ratedHash).not.toBe(FROZEN_COMBO.behaviorId)
    expect(FROZEN_COMBO.ratedHash).not.toBe(FROZEN_COMBO.portfolioId)
    expect(FROZEN_COMBO.behaviorId).not.toBe(FROZEN_COMBO.portfolioId)
  })

  it("关闭臂身份偏离冻结语义哈希时拒跑", () => {
    const ok = frozenIdentityErrors({ offArmBehaviorId: FROZEN_COMBO.ratedHash, loadedPortfolioId: FROZEN_COMBO.portfolioId })
    expect(ok).toEqual([])
    const mismatch = frozenIdentityErrors({ offArmBehaviorId: FROZEN_COMBO.behaviorId, loadedPortfolioId: FROZEN_COMBO.portfolioId })
    expect(mismatch.join("\n")).toContain("ratedHash")
  })

  it("装配后的组合内容身份偏离冻结记录时拒跑", () => {
    const errors = frozenIdentityErrors({ offArmBehaviorId: FROZEN_COMBO.ratedHash, loadedPortfolioId: "000000000000" })
    expect(errors.join("\n")).toContain("内容身份")
  })

  it("配对单元数 = 对手数 × 种子数，每臂局数 = 单元数 × 2", () => {
    for (const seeds of [2, 4, 8, 24]) {
      const prereg = preregOf({
        seeds: devSeedsOf().slice(0, seeds),
        arms: [
          { armId: "solver-off", configCanonical: null, fingerprint: "f", behaviorIdVersion: 3, behaviorId: "a" },
          { armId: "solver-on", configCanonical: null, fingerprint: "g", behaviorIdVersion: 4, behaviorId: "b" },
        ],
        createdAt: "",
      })
      const matrix = prereg.matrix
      expect(matrix.pairingUnits).toBe(REFERENCE_OPPONENTS.length * seeds)
      expect(matrix.callsPerArm).toBe(matrix.pairingUnits)
      expect(matrix.gamesPerArm).toBe(matrix.pairingUnits * 2)
      expect(matrix.totalGames).toBe(matrix.gamesPerArm * matrix.arms)
      expect(matrix.warmupCalls).toBe(REFERENCE_OPPONENTS.length * matrix.arms)
    }
  })

  it("机时估算随单元数线性增长，且用实测标定值", () => {
    const two = estimateMachineSeconds({ seeds: 2 })
    const four = estimateMachineSeconds({ seeds: 4 })
    expect(two.seconds).toBeGreaterThan(0)
    expect(four.seconds).toBeGreaterThan(two.seconds)
    expect(four.seconds).toBeLessThan(two.seconds * 2.5)
    expect(TIMING_CALIBRATION.pairMsOn).toBeGreaterThan(TIMING_CALIBRATION.pairMsOff)
  })

  it("四臂覆盖两个因子的全部组合，且演化种子互不相同", () => {
    const combos = new Set(FOUR_ARMS.map((arm) => arm.expressibility + "|" + arm.turnSolver))
    expect(combos.size).toBe(4)
    expect(new Set(FOUR_ARMS.map((arm) => arm.evolutionSeedBase)).size).toBe(4)
  })
})
