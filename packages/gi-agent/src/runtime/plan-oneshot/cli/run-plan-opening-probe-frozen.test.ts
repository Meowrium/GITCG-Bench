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
 * `plan:opening-probe --candidate-plan`（冻结复合计划通道）单测（零引擎、零对局）：
 *
 * 1. 候选是**整份计划**：报告记录完整计划 sha256 / 声明与重算 planId / parentPlanId /
 *    逐叶 diff，`candidateSource=frozen-composite-plan`，候选臂跑的确实是该冻结计划；
 * 2. opening entries + sha 仍随候选落盘（route-audit 首改闸的绑定对象）；
 * 3. 身份不符（文件 sha / planId / parentPlanId / 陈旧 planId / no-op 首发 / 预注册
 *    frozenPlan 缺失）全部在**跑任何一局之前** fail-fast；
 * 4. 与 `--candidate` 互斥；旧默认（无 --candidate-plan）不变。
 */

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  parseOpeningProbeArgs,
  runOpeningProbe,
  type OpeningProbeCliArgs,
  type OpeningProbeDeps,
} from "./run-plan-opening-probe.js"
import { OPENING_PREREG_SCHEMA } from "../opening-prereg.js"
import type { OpeningProbeReport } from "../opening-probe.js"
import { computePlanId } from "../validate.js"
import { patchOpsSha256Of } from "../plan-patch.js"
import type { OpeningOutcomeRow } from "../opening-outcome.js"
import type { OpeningOutcomeRun } from "./opening-outcome-io.js"

const PARENT_PLAN = {
  version: "GamePlanV1",
  planId: "parent-plan",
  parentPlanId: null,
  context: { deckCode: "own-deck", gameVersion: "v4.8.0" },
  opening: { chooseActive: [{ characterDefId: 1305, reason: "base" }], mulligan: [], reroll: [] },
  rules: [{ priority: 30, when: [], then: { action_case: "declareEnd" }, reason: "base end" }],
  phases: [],
  fallback: { policy: "baseline" },
} as unknown as Record<string, unknown>

const OPPONENT_PLAN = { ...PARENT_PLAN, planId: "opp-plan" }

/** 构造一份 planId 自洽的冻结复合候选（parent = base planId） */
function frozenPlanOf(firstActive: number, declaredPlanIdOverride?: string): Record<string, unknown> {
  const candidate = {
    ...PARENT_PLAN,
    planId: "placeholder",
    parentPlanId: "parent-plan",
    opening: {
      chooseActive: [{ characterDefId: firstActive, reason: "composite candidate opening" }],
      mulligan: [{ keep: { cardDefId: 322008 }, reason: "keep Liben" }],
      reroll: [],
    },
    rules: [
      { priority: 5, when: [{ field: "self.active.defId", op: "==", value: firstActive }], then: { action_case: "useSkill" }, reason: "composite rule" },
      { priority: 30, when: [], then: { action_case: "declareEnd" }, reason: "base end" },
    ],
  } as unknown as Record<string, unknown>
  const planId = computePlanId(candidate as never)
  candidate.planId = declaredPlanIdOverride ?? planId
  return candidate
}

function row(firstActive: number): OpeningOutcomeRow {
  return {
    side: 0,
    firstActiveDefId: firstActive,
    firstActiveEntityId: 101,
    hurtR1: 2,
    dealtR1: 6,
    actHpEndR1: 8,
    actDefEndR1: firstActive,
    diceLeftR1: 1,
    diceUsableR1: 1,
    diceFacesR1: [3],
    leftFieldRound: null,
    defeatedRound: null,
    keptCardsPlayedR1: 2,
    mulliganTossedDefIds: [],
    mulliganTossedCount: 0,
    actionsR1: 9,
    winner: 0,
    rounds: 6,
    basis: "mutations",
    mechanics: {
      dealtThroughR3: firstActive === 2203 ? 12 : 8,
      dealtByRound: [3, 3, 2],
      chongyunEInR2: 1,
      frostFieldAtR3Start: 1,
      sayuWolfBeforeR3: 0,
      sayuDealtThroughR3: 4,
      freezeR2R3: 0,
      yelanBurstByT2End: 0,
      notes: [],
    },
  }
}

function runOf(dir: string, seedBase: number, firstActive: number, planId: string): OpeningOutcomeRun {
  return {
    runDir: dir,
    fileSide: 0,
    planFile: null,
    plan: null,
    planId,
    games: [0, 1].map((index) => ({
      seed: seedBase + index,
      gameDir: `game-${index}`,
      deckCharacterDefIds: [1305, 1209, 2203],
      row: row(firstActive),
    })),
    deckCharacterDefIds: [1305, 1209, 2203],
    coverage: [],
    currentOpening: { chooseActiveDefIds: [1305], mulliganRuleCount: 0, reroll: null },
    warnings: [],
  }
}

interface World {
  root: string
  evidenceDir: string
  candidatePath: string
  candidatePlan: Record<string, unknown>
  candidateBytesSha: string
  deps: OpeningProbeDeps
  batchCalls: () => number
  armPlan: () => Record<string, unknown> | null
}

function makeWorld(candidate: Record<string, unknown>): World {
  const root = mkdtempSync(join(tmpdir(), "rs-openprobe-frozen-"))
  const evidenceDir = join(root, "evidence")
  mkdirSync(evidenceDir, { recursive: true })
  writeFileSync(join(root, "opp.json"), JSON.stringify(OPPONENT_PLAN), "utf-8")
  const candidatePath = join(root, "candidate.json")
  const candidateBytes = JSON.stringify(candidate)
  writeFileSync(candidatePath, candidateBytes, "utf-8")
  let calls = 0
  let armPlan: Record<string, unknown> | null = null
  const deps: OpeningProbeDeps = {
    readEvidenceArtifacts: (async () => ({})) as unknown as OpeningProbeDeps["readEvidenceArtifacts"],
    loadPlanWithValidation: (async (file: string) => {
      if (file.endsWith("candidate.json")) return candidate as never
      if (file.endsWith("opp.json")) return OPPONENT_PLAN as never
      return PARENT_PLAN as never
    }) as unknown as OpeningProbeDeps["loadPlanWithValidation"],
    deriveGateEvidence: (() => ({
      side: 0,
      errors: [],
      warnings: [],
      opponentDeckCode: "opp-deck",
      opponentPlanFile: join(root, "opp.json"),
      gameVersionCandidate: undefined,
      evidence: { seedBase: 972000 },
    })) as unknown as OpeningProbeDeps["deriveGateEvidence"],
    resolveGateVersion: (() => ({ errors: [], warnings: [], declared: "v4.8.0", configCandidate: "v4.8.0" })) as unknown as OpeningProbeDeps["resolveGateVersion"],
    resolveBatchGameVersion: (() => ({ gameVersion: "v4.8.0", warnings: [] })) as unknown as OpeningProbeDeps["resolveBatchGameVersion"],
    assertOpponentAlignment: (() => undefined) as unknown as OpeningProbeDeps["assertOpponentAlignment"],
    loadOpeningOutcomeRun: (async (dir: string) => dir === evidenceDir
      ? runOf(evidenceDir, 972000, 1305, "parent-plan")
      : runOf(dir, 972000, 2203, "candidate-plan")) as unknown as OpeningProbeDeps["loadOpeningOutcomeRun"],
    gateBatchConfigOf: (() => ({})) as unknown as OpeningProbeDeps["gateBatchConfigOf"],
    runPlanBatch: (async (input: { plan: Record<string, unknown> }) => {
      calls++
      armPlan = input.plan
      return {}
    }) as unknown as OpeningProbeDeps["runPlanBatch"],
    relativePosixPath: ((_: string, path: string) => path) as unknown as OpeningProbeDeps["relativePosixPath"],
  }
  return {
    root,
    evidenceDir,
    candidatePath,
    candidatePlan: candidate,
    candidateBytesSha: createHash("sha256").update(candidateBytes).digest("hex"),
    deps,
    batchCalls: () => calls,
    armPlan: () => armPlan,
  }
}

function argsOf(world: World, over: Partial<OpeningProbeCliArgs> = {}): OpeningProbeCliArgs {
  return {
    runDir: world.evidenceDir,
    outDir: join(world.root, "probe"),
    side: null,
    planFile: null,
    sections: ["chooseActive"],
    games: 2,
    seedBase: 972000,
    maxCandidates: 1,
    concurrency: 1,
    traceSignatures: "lean",
    alpha: 0.05,
    force: false,
    allowOpponentMismatch: true,
    reuseBaseline: true,
    sidecarPath: null,
    preregFile: null,
    candidate: null,
    candidatePlanFile: world.candidatePath,
    ...over,
  }
}

function preregOf(world: World, over: Record<string, unknown> = {}): Record<string, unknown> {
  const candidate = world.candidatePlan
  const opening = candidate.opening as { chooseActive: { characterDefId: number }[] }
  return {
    schema: OPENING_PREREG_SCHEMA,
    experimentId: "route-opening-composite-human-20261103",
    unitId: "A",
    section: "chooseActive",
    primary: { endpoint: "dealtThroughR3", preferred: "higher", rationale: "composite package primary" },
    secondary: [{ endpoint: "dealtR1", preferred: "higher", rationale: "secondary" }],
    candidate: { section: "chooseActive", defId: opening.chooseActive[0]!.characterDefId },
    planId: "parent-plan",
    planFile: "p.json",
    opponentPlanId: "opp-plan",
    opponentKind: "plan",
    gameVersion: "v4.8.0",
    seedBase: 972000,
    games: 2,
    alpha: 0.05,
    stopRule: "no retry",
    humanHypothesis: "composite",
    frozenPlan: {
      file: world.candidatePath,
      sha256: world.candidateBytesSha,
      planId: String(candidate.planId),
      parentPlanId: "parent-plan",
    },
    ...over,
  }
}

function writePrereg(world: World, over: Record<string, unknown> = {}): string {
  const path = join(world.root, `prereg-${Math.random().toString(36).slice(2)}.json`)
  writeFileSync(path, JSON.stringify(preregOf(world, over)), "utf-8")
  return path
}

describe("parseOpeningProbeArgs 与 --candidate-plan", () => {
  it("--candidate-plan 与 --candidate 互斥；只给 --prereg 时要求二者之一", () => {
    expect(() => parseOpeningProbeArgs([
      "--run-dir", "r", "--out", "o", "--candidate", "chooseActive:2203", "--candidate-plan", "c.json",
    ])).toThrow(/互斥/)
    expect(() => parseOpeningProbeArgs(["--run-dir", "r", "--out", "o", "--prereg", "p.json"]))
      .toThrow(/--candidate chooseActive:<defId> 或 --candidate-plan/)
  })
})

describe("冻结复合候选：成功路径", () => {
  it("报告记录包级身份/diff；候选臂 = 该冻结计划；entries+sha 仍可绑定", async () => {
    const world = makeWorld(frozenPlanOf(2203))
    const preregPath = writePrereg(world)
    const result = await runOpeningProbe(argsOf(world, { preregFile: preregPath }), world.deps)
    const report: OpeningProbeReport = result.report
    expect(report.candidateSource).toBe("frozen-composite-plan")
    expect(report.candidates).toHaveLength(1)
    const candidate = report.candidates[0]!
    expect(candidate.frozenPlan?.sha256).toBe(world.candidateBytesSha)
    expect(candidate.frozenPlan?.planId).toBe(String(world.candidatePlan.planId))
    expect(candidate.frozenPlan?.parentPlanId).toBe("parent-plan")
    expect((candidate.frozenPlan?.diff.length ?? 0)).toBeGreaterThan(0)
    expect(candidate.frozenPlan?.diffSummary.opening).toBeGreaterThan(0)
    expect(candidate.frozenPlan?.diffSummary.rules).toBeGreaterThan(0)
    // D3：报告携带机械判定的可复现性（该 fixture 的新规则插在数组头部 ⇒ 数组序不可复现）。
    expect(candidate.frozenPlan?.atomicExpressible).toBe(false)
    expect(candidate.frozenPlan?.opsBlockers?.join(" ")).toContain("rule-array-order")
    const opening = world.candidatePlan.opening as { chooseActive: unknown[] }
    expect(candidate.entries).toEqual(opening.chooseActive)
    expect(candidate.entriesSha256).toBeTypeOf("string")
    // 候选臂收到的就是冻结计划（planId 未被重算/改写）
    expect(world.batchCalls()).toBe(1)
    expect(world.armPlan()?.planId).toBe(String(world.candidatePlan.planId))
  })
})

describe("冻结复合候选：可复现的包在报告里带 canonical op 组（D3）", () => {
  it("规则数组序与 patch 可表达一致 ⇒ atomicExpressible=true + ops（不依赖 leaf diff）", async () => {
    const base = frozenPlanOf(2203)
    const rules = base.rules as Record<string, unknown>[]
    // 新增规则用 start 可派生的 priority（base 只有 30 ⇒ start=29），数组序 = kept + append
    const reordered: Record<string, unknown> = { ...base, rules: [rules[1]!, { ...rules[0]!, priority: 29 }] }
    reordered.planId = computePlanId(reordered as never)
    const world = makeWorld(reordered)
    const preregPath = writePrereg(world)
    const result = await runOpeningProbe(argsOf(world, { preregFile: preregPath }), world.deps)
    const candidate = result.report.candidates[0]!
    expect(candidate.frozenPlan?.atomicExpressible).toBe(true)
    expect(Array.isArray(candidate.frozenPlan?.ops)).toBe(true)
    expect((candidate.frozenPlan?.ops?.length ?? 0)).toBeGreaterThan(0)
    // P1-7：ops 的 canonical sha256 必须与报告里的 op 组一致（服务端 payload 的绑定值）。
    expect(candidate.frozenPlan?.opsSha256).toBe(patchOpsSha256Of(candidate.frozenPlan?.ops as never))
  })

  it("候选改了 predictions ⇒ 报告把 tested predictions 与 ops sha 一起记下（服务端 payload）", async () => {
    const base = frozenPlanOf(2203)
    const rules = base.rules as Record<string, unknown>[]
    const testedPredictions = { winRateEstimate: 0.5, expectedRounds: 7, confidence: 0.3, keyThreats: [] }
    const withPredictions: Record<string, unknown> = {
      ...base,
      rules: [rules[1]!, { ...rules[0]!, priority: 29 }],
      predictions: testedPredictions,
    }
    withPredictions.planId = computePlanId(withPredictions as never)
    const world = makeWorld(withPredictions)
    const result = await runOpeningProbe(argsOf(world, { preregFile: writePrereg(world) }), world.deps)
    const candidate = result.report.candidates[0]!
    expect(candidate.frozenPlan?.atomicExpressible).toBe(true)
    expect(candidate.frozenPlan?.predictions).toEqual(testedPredictions)
    expect(candidate.frozenPlan?.opsSha256).toBe(patchOpsSha256Of(candidate.frozenPlan?.ops as never))
  })
})

describe("冻结复合候选：身份不符一律跑前 fail-fast", () => {
  it("预注册 frozenPlan.sha256 不符 ⇒ 零对局", async () => {
    const world = makeWorld(frozenPlanOf(2203))
    const preregPath = writePrereg(world, { frozenPlan: { file: "x", sha256: "0".repeat(64), planId: String(world.candidatePlan.planId), parentPlanId: "parent-plan" } })
    await expect(runOpeningProbe(argsOf(world, { preregFile: preregPath }), world.deps)).rejects.toThrow(/sha256/)
    expect(world.batchCalls()).toBe(0)
  })

  it("候选 parentPlanId ≠ base ⇒ 零对局", async () => {
    const bad: Record<string, unknown> = { ...frozenPlanOf(2203), parentPlanId: "someone-else" }
    bad.planId = computePlanId(bad as never)
    const world = makeWorld(bad)
    await expect(runOpeningProbe(argsOf(world, { preregFile: writePrereg(world) }), world.deps))
      .rejects.toThrow(/parentPlanId/)
    expect(world.batchCalls()).toBe(0)
  })

  it("声明 planId 陈旧（≠ 内容重算）⇒ 零对局", async () => {
    const world = makeWorld(frozenPlanOf(2203, "deadbeefcafe"))
    await expect(runOpeningProbe(argsOf(world), world.deps)).rejects.toThrow(/内容寻址重算/)
    expect(world.batchCalls()).toBe(0)
  })

  it("候选首发 = base 首发（no-op）⇒ 零对局", async () => {
    const world = makeWorld(frozenPlanOf(1305))
    await expect(runOpeningProbe(argsOf(world), world.deps)).rejects.toThrow(/no-op/)
    expect(world.batchCalls()).toBe(0)
  })

  it("预注册没有 frozenPlan 但 run 给了 --candidate-plan ⇒ 零对局", async () => {
    const world = makeWorld(frozenPlanOf(2203))
    const preregPath = writePrereg(world, { frozenPlan: undefined })
    await expect(runOpeningProbe(argsOf(world, { preregFile: preregPath }), world.deps))
      .rejects.toThrow(/没有 frozenPlan 身份/)
    expect(world.batchCalls()).toBe(0)
  })

  it("候选计划文件不存在 ⇒ 跑前失败", async () => {
    const world = makeWorld(frozenPlanOf(2203))
    await expect(runOpeningProbe(argsOf(world, { candidatePlanFile: join(world.root, "missing.json") }), world.deps))
      .rejects.toThrow(/不可读/)
    expect(world.batchCalls()).toBe(0)
    expect(existsSync(join(world.root, "probe", "opening-probe.json"))).toBe(false)
  })
})

describe("两阶段（P0-2）：确认期冻结候选字节与零 LLM 自证", () => {
  it("phase=confirmation ⇒ 报告落 phase/llmSessions=0/frozen sha；候选臂照旧只跑 1 个", async () => {
    const world = makeWorld(frozenPlanOf(2203))
    const preregPath = writePrereg(world, { phase: "confirmation", explorationSeeds: [950000, 950001] })
    const result = await runOpeningProbe(argsOf(world, { preregFile: preregPath }), world.deps)
    const report = result.report
    expect(report.phase).toBe("confirmation")
    expect(report.llmSessions).toBe(0)
    expect(report.prereg?.phase).toBe("confirmation")
    expect(report.prereg?.explorationSeeds).toEqual([950000, 950001])
    expect(report.prereg?.frozen).toContain("phase")
    expect(report.prereg?.frozen).toContain("explorationSeeds")
    expect(report.candidates[0]?.frozenPlan?.sha256).toBe(world.candidateBytesSha)
    expect(world.batchCalls()).toBe(1)
  })

  it("phase=confirmation 的确认种子与探索种子重叠 ⇒ 预注册形态非法、零对局", async () => {
    const world = makeWorld(frozenPlanOf(2203))
    // 预注册 seedBase 972000..972001，故意声明探索期同种子
    const preregPath = writePrereg(world, { phase: "confirmation", explorationSeeds: [972000, 972001] })
    await expect(runOpeningProbe(argsOf(world, { preregFile: preregPath }), world.deps))
      .rejects.toThrow(/重叠/)
    expect(world.batchCalls()).toBe(0)
    expect(existsSync(join(world.root, "probe", "opening-probe.json"))).toBe(false)
  })

  it("冻结后改候选字节 ⇒ 确认期在跑任何一局之前 fail-fast（不再放行）", async () => {
    const world = makeWorld(frozenPlanOf(2203))
    const preregPath = writePrereg(world, { phase: "confirmation", explorationSeeds: [] })
    // 冻结之后把候选文件字节改掉（内容语义不变，只变字节）——sha256 必须对不上
    const candidate = world.candidatePlan as Record<string, unknown>
    writeFileSync(world.candidatePath, `${JSON.stringify(candidate, null, 2)}\n`, "utf-8")
    await expect(runOpeningProbe(argsOf(world, { preregFile: preregPath }), world.deps))
      .rejects.toThrow(/sha256/)
    expect(world.batchCalls()).toBe(0)
    expect(existsSync(join(world.root, "probe", "opening-probe.json"))).toBe(false)
  })

  it("phase=exploration ⇒ 报告标探索期；探索期不受 --max-candidates 1 限制", async () => {
    const world = makeWorld(frozenPlanOf(2203))
    const preregPath = writePrereg(world, { phase: "exploration" })
    const result = await runOpeningProbe(argsOf(world, { preregFile: preregPath, maxCandidates: 2 }), world.deps)
    expect(result.report.phase).toBe("exploration")
    expect(result.report.llmSessions).toBe(0)
    expect(result.report.prereg?.phase).toBe("exploration")
    expect(world.batchCalls()).toBe(1)
  })

  it("旧单阶段（无 phase 键）报告不落 phase/llmSessions 键（默认兼容）", async () => {
    const world = makeWorld(frozenPlanOf(2203))
    const result = await runOpeningProbe(argsOf(world, { preregFile: writePrereg(world) }), world.deps)
    expect(result.report.phase).toBeUndefined()
    expect(result.report.llmSessions).toBeUndefined()
    expect(result.report.prereg?.phase).toBeUndefined()
    expect("phase" in (result.report.prereg as object)).toBe(false)
  })
})
