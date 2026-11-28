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
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * `plan:opening-probe` **多候选整包**（P1-5 / P1-8）单测（零引擎、零对局、零 LLM）：
 *
 * 1. 一个 unit 形成 ≥2 个完整候选包：重复 `--candidate-plan`，每个候选各跑一条臂，
 *    复用既有 frozen candidate-plan / probe 路径（不新造仿真器）；
 * 2. 报告按 α/(3×k) 判（k=候选数），并落 `candidatesTested` / `mde` / `selectionBias`；
 * 3. `<out>/comparison.json` 记录每候选端点 + n + **为什么没选它**，并逐对跑
 *    `plan-diff` 的机制化差异判据（opening ≥1 + 规则/时序 ≥1）；
 * 4. 种子语义：一个 run 里多个候选共享同一阶梯 ⇒ 必须在预注册里声明
 *    `candidateSeedPairing=shared-crn`；声明 independent（缺省）⇒ 跑前 fail-fast、0 对局；
 * 5. 候选集合 / 种子阶梯 / planId 重复 全部在跑任何一局之前 fail-fast（dry-run 语义）。
 */

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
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
import { OPENING_PROBE_GUARDS, type OpeningProbeComparison, type OpeningProbeReport } from "../opening-probe.js"
import { computePlanId } from "../validate.js"
import type { OpeningOutcomeRow } from "../opening-outcome.js"
import type { OpeningOutcomeRun } from "./opening-outcome-io.js"

const SEED_BASE = 970000
const GAMES = 8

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
function frozenPlanOf(firstActive: number, action: "useSkill" | "playCard"): Record<string, unknown> {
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
      { priority: 5, when: [{ field: "round", op: "==", value: 2 }], then: { action_case: action }, reason: "composite rule" },
      { priority: 30, when: [], then: { action_case: "declareEnd" }, reason: "base end" },
    ],
  } as unknown as Record<string, unknown>
  candidate.planId = computePlanId(candidate as never)
  return candidate
}

function mechanicsOf(dealtThroughR3: number): OpeningOutcomeRow["mechanics"] {
  return {
    dealtThroughR3,
    dealtByRound: [3, 3, 2],
    chongyunEInR2: 1,
    frostFieldAtR3Start: 1,
    sayuWolfBeforeR3: 0,
    sayuDealtThroughR3: 4,
    freezeR2R3: 0,
    yelanBurstByT2End: 0,
    notes: [],
  }
}

function row(firstActive: number, dealtR1: number): OpeningOutcomeRow {
  return {
    side: 0,
    firstActiveDefId: firstActive,
    firstActiveEntityId: 101,
    hurtR1: 2,
    dealtR1,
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
    mechanics: mechanicsOf(dealtR1),
  }
}

function runOf(dir: string, firstActive: number, dealtR1: number | readonly number[], planId: string): OpeningOutcomeRun {
  const dealtOf = (index: number): number => (typeof dealtR1 === "number" ? dealtR1 : dealtR1[index % dealtR1.length]!)
  return {
    runDir: dir,
    fileSide: 0,
    planFile: null,
    plan: null,
    planId,
    games: Array.from({ length: GAMES }, (_, index) => ({
      seed: SEED_BASE + index,
      gameDir: `game-${index}`,
      deckCharacterDefIds: [1305, 2203, 1209],
      row: row(firstActive, dealtOf(index)),
    })),
    deckCharacterDefIds: [1305, 2203, 1209],
    coverage: [],
    currentOpening: { chooseActiveDefIds: [1305], mulliganRuleCount: 0, reroll: null },
    warnings: [],
  }
}

interface CandidateFile {
  path: string
  plan: Record<string, unknown>
  sha256: string
  planId: string
}

interface World {
  root: string
  evidenceDir: string
  candidates: CandidateFile[]
  deps: OpeningProbeDeps
  batchCalls: () => number
}

function candidateFileOf(root: string, name: string, plan: Record<string, unknown>): CandidateFile {
  const path = join(root, name)
  const bytes = JSON.stringify(plan)
  writeFileSync(path, bytes, "utf-8")
  return {
    path,
    plan,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    planId: String(plan.planId),
  }
}

function makeWorld(input: { a: Record<string, unknown>; b: Record<string, unknown> }): World {
  const root = mkdtempSync(join(tmpdir(), "rs-openprobe-multi-"))
  const evidenceDir = join(root, "evidence")
  mkdirSync(evidenceDir, { recursive: true })
  writeFileSync(join(root, "opp.json"), JSON.stringify(OPPONENT_PLAN), "utf-8")
  const candidates = [candidateFileOf(root, "candidate-a.json", input.a), candidateFileOf(root, "candidate-b.json", input.b)]
  let calls = 0
  const byPath = new Map<string, Record<string, unknown>>([
    ...candidates.map((candidate) => [candidate.path, candidate.plan] as const),
    [join(root, "opp.json"), OPPONENT_PLAN],
  ])
  const deps: OpeningProbeDeps = {
    readEvidenceArtifacts: (async () => ({})) as unknown as OpeningProbeDeps["readEvidenceArtifacts"],
    loadPlanWithValidation: (async (file: string) => (byPath.get(file) ?? PARENT_PLAN) as never) as unknown as OpeningProbeDeps["loadPlanWithValidation"],
    deriveGateEvidence: (() => ({
      side: 0,
      errors: [],
      warnings: [],
      opponentDeckCode: "opp-deck",
      opponentPlanFile: join(root, "opp.json"),
      gameVersionCandidate: undefined,
      evidence: { seedBase: SEED_BASE },
    })) as unknown as OpeningProbeDeps["deriveGateEvidence"],
    resolveGateVersion: (() => ({ errors: [], warnings: [], declared: "v4.8.0", configCandidate: "v4.8.0" })) as unknown as OpeningProbeDeps["resolveGateVersion"],
    resolveBatchGameVersion: (() => ({ gameVersion: "v4.8.0", warnings: [] })) as unknown as OpeningProbeDeps["resolveBatchGameVersion"],
    assertOpponentAlignment: (() => undefined) as unknown as OpeningProbeDeps["assertOpponentAlignment"],
    // 证据臂 = base（dealt 6）；候选 A = 8/8 全升（dealt 7）；候选 B = 4 升 4 平（dealt 7/6）
    loadOpeningOutcomeRun: (async (dir: string) => {
      if (dir === evidenceDir) return runOf(evidenceDir, 1305, 6, "parent-plan")
      if (dir.includes(candidates[0]!.planId)) return runOf(dir, 2203, 7, candidates[0]!.planId)
      // 候选 B：4 个种子 +1、4 个持平（decisive=4 ⇒ p=1/16 ⇒ no-shift）
      if (dir.includes(candidates[1]!.planId)) return runOf(dir, 1209, [7, 7, 7, 7, 6, 6, 6, 6], candidates[1]!.planId)
      return runOf(dir, 1305, 6, "parent-plan")
    }) as unknown as OpeningProbeDeps["loadOpeningOutcomeRun"],
    gateBatchConfigOf: (() => ({})) as unknown as OpeningProbeDeps["gateBatchConfigOf"],
    runPlanBatch: (async () => {
      calls++
      return {}
    }) as unknown as OpeningProbeDeps["runPlanBatch"],
    relativePosixPath: ((_: string, path: string) => path) as unknown as OpeningProbeDeps["relativePosixPath"],
  }
  return { root, evidenceDir, candidates, deps, batchCalls: () => calls }
}

function argsOf(world: World, over: Partial<OpeningProbeCliArgs> = {}): OpeningProbeCliArgs {
  return {
    runDir: world.evidenceDir,
    outDir: join(world.root, "probe"),
    side: null,
    planFile: null,
    sections: ["chooseActive"],
    games: GAMES,
    seedBase: SEED_BASE,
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
    candidatePlanFile: world.candidates[0]!.path,
    candidatePlanFiles: world.candidates.map((candidate) => candidate.path),
    ...over,
  }
}

function preregOf(world: World, over: Record<string, unknown> = {}): Record<string, unknown> {
  const [a, b] = world.candidates
  return {
    schema: OPENING_PREREG_SCHEMA,
    experimentId: "route-opening-multi-candidate-20261104",
    unitId: "A",
    section: "chooseActive",
    primary: { endpoint: "dealtR1", preferred: "higher", rationale: "round-1 damage is the mechanism endpoint under test" },
    secondary: [],
    candidate: { section: "chooseActive", defId: 2203 },
    planId: "parent-plan",
    planFile: "p.json",
    opponentPlanId: "opp-plan",
    opponentKind: "plan",
    gameVersion: "v4.8.0",
    seedBase: SEED_BASE,
    games: GAMES,
    alpha: 0.05,
    stopRule: "no retry, no candidate expansion",
    humanHypothesis: "two complete candidate bundles compared against one baseline",
    candidateCount: 2,
    candidatePlans: [
      { planId: a!.planId, sha256: a!.sha256 },
      { planId: b!.planId, sha256: b!.sha256 },
    ],
    candidateSeedPairing: "shared-crn",
    ...over,
  }
}

function writePrereg(world: World, over: Record<string, unknown> = {}): string {
  const path = join(world.root, `prereg-${Math.random().toString(36).slice(2)}.json`)
  writeFileSync(path, JSON.stringify(preregOf(world, over)), "utf-8")
  return path
}

describe("多候选整包 probe（P1-5 / P1-8）", () => {
  it("两个冻结候选各跑一条臂；报告按 α/(3×2) 判，comparison.json 落每候选端点/n/未选理由", async () => {
    const world = makeWorld({ a: frozenPlanOf(2203, "useSkill"), b: frozenPlanOf(1209, "playCard") })
    const result = await runOpeningProbe(argsOf(world, { preregFile: writePrereg(world) }), world.deps)
    const report: OpeningProbeReport = result.report
    expect(report.candidateSource).toBe("frozen-composite-plan")
    expect(report.candidates).toHaveLength(2)
    expect(report.candidates.map((candidate) => candidate.planId)).toEqual(world.candidates.map((candidate) => candidate.planId))
    expect(report.candidatesTested).toBe(2)
    expect(report.alphaAdjusted).toBeCloseTo(0.05 / 6, 12)
    // n=8、α/6=0.00833 ⇒ 8/8 同向（1/256）才达标
    expect(report.mde).toMatchObject({ n: 8, decisive: 8 })
    expect(report.selectionBias).toContain("NOT a strength verdict")
    // 基线 1 条臂 + 2 条候选臂（--reuse-baseline 复用了证据目录，故只跑候选）
    expect(world.batchCalls()).toBe(2)

    const comparison = JSON.parse(readFileSync(result.comparisonPath as string, "utf-8")) as OpeningProbeComparison
    expect(comparison.threshold).toEqual({ sections: 3, candidates: 2, denominator: 6, threshold: 0.05 / 6 })
    expect(comparison.entries).toHaveLength(2)
    for (const entry of comparison.entries) {
      expect(entry.n).toBe(GAMES)
      expect(entry.primary.endpoint).toBe("dealtR1")
      expect(entry.diffVsBase).not.toBeNull()
      expect(entry.diffVsBase?.opening).toBeGreaterThan(0)
      expect(entry.diffVsBase?.rules).toBeGreaterThan(0)
    }
    // A 的 8/8 全升过 α/6；B 的 4 升 4 平读不出
    expect(comparison.selection.selectedLabel).toBe(`frozen-${world.candidates[0]!.planId}`)
    const notSelected = comparison.entries.filter((entry) => !entry.selected)
    expect(notSelected).toHaveLength(1)
    expect(notSelected[0]?.whyNotSelected).toContain("not selected")
    expect(notSelected[0]?.whyNotSelected).toContain("no-shift")
    // 两两机制差异：opening 与 rules 都不同 ⇒ 最小差异判据通过
    expect(comparison.pairwise).toHaveLength(1)
    expect(comparison.pairwise[0]).toMatchObject({ ok: true })
    expect(comparison.pairwise[0]?.opening).toBeGreaterThanOrEqual(1)
    expect(comparison.pairwise[0]?.rules).toBeGreaterThanOrEqual(1)
    expect(comparison.guards).toContain(OPENING_PROBE_GUARDS[0])

    // report.md 与 comparison.json 同源（多候选段）
    const markdown = readFileSync(result.markdownPath, "utf-8")
    expect(markdown).toContain("多候选比较")
    expect(markdown).toContain("corrected threshold alpha/(3×2)=0.0083")
  })


  it("预注册声明 3 个候选、本 run 只给 2 个 ⇒ 跑前 fail-fast、0 对局（候选集合必须全量运行）", async () => {
    const world = makeWorld({ a: frozenPlanOf(2203, "useSkill"), b: frozenPlanOf(1209, "playCard") })
    const preregPath = writePrereg(world, {
      candidateCount: 3,
      candidatePlans: [
        { planId: world.candidates[0]!.planId, sha256: world.candidates[0]!.sha256 },
        { planId: world.candidates[1]!.planId, sha256: world.candidates[1]!.sha256 },
        { planId: "plan-c", sha256: "c".repeat(64) },
      ],
    })
    await expect(runOpeningProbe(argsOf(world, { preregFile: preregPath }), world.deps))
      .rejects.toThrow(/全量运行|只给了 2 个/)
    expect(world.batchCalls()).toBe(0)
    expect(existsSync(join(world.root, "probe", "opening-probe.json"))).toBe(false)
  })
  it("声明 independent（缺省）却在同一 run 里测 2 个候选 ⇒ 跑前 fail-fast、0 对局", async () => {
    const world = makeWorld({ a: frozenPlanOf(2203, "useSkill"), b: frozenPlanOf(1209, "playCard") })
    const preregPath = writePrereg(world, { candidateSeedPairing: undefined })
    await expect(runOpeningProbe(argsOf(world, { preregFile: preregPath }), world.deps))
      .rejects.toThrow(/shared-crn/)
    expect(world.batchCalls()).toBe(0)
    expect(existsSync(join(world.root, "probe", "opening-probe.json"))).toBe(false)
  })

  it("候选不在预注册 candidatePlans 内 ⇒ 跑前 fail-fast、0 对局", async () => {
    const world = makeWorld({ a: frozenPlanOf(2203, "useSkill"), b: frozenPlanOf(1209, "playCard") })
    // 第三个候选文件：内容机制上与 A/B 不同，但不在预注册的候选集合里
    const extra = candidateFileOf(world.root, "candidate-c.json", frozenPlanOf(1507, "playCard"))
    const baseLoader = world.deps.loadPlanWithValidation
    world.deps.loadPlanWithValidation = (async (file: string) =>
      file === extra.path ? extra.plan as never : baseLoader(file)) as typeof baseLoader
    const preregPath = writePrereg(world)
    await expect(runOpeningProbe(argsOf(world, {
      preregFile: preregPath,
      candidatePlanFiles: [...world.candidates.map((candidate) => candidate.path), extra.path],
    }), world.deps)).rejects.toThrow(/不在预注册 candidatePlans 内/)
    expect(world.batchCalls()).toBe(0)
    expect(existsSync(join(world.root, "probe", "opening-probe.json"))).toBe(false)
  })

  it("预注册 candidateLadders 与 z 本轮阶梯不符 ⇒ 跑前 fail-fast、0 对局", async () => {
    const world = makeWorld({ a: frozenPlanOf(2203, "useSkill"), b: frozenPlanOf(1209, "playCard") })
    const preregPath = writePrereg(world, {
      candidateSeedPairing: "independent",
      candidateLadders: [
        { id: "A", seedBase: SEED_BASE, games: GAMES },
        { id: "B", seedBase: SEED_BASE + 100, games: GAMES },
      ],
    })
    await expect(runOpeningProbe(argsOf(world, { preregFile: preregPath, seedBase: SEED_BASE + 8 }), world.deps))
      .rejects.toThrow(/candidateLadders/)
    expect(world.batchCalls()).toBe(0)
  })

  it("同一冻结计划给两次（同 planId）⇒ 拒绝（同内容 = 同候选）", async () => {
    const plan = frozenPlanOf(2203, "useSkill")
    const world = makeWorld({ a: plan, b: plan })
    await expect(runOpeningProbe(argsOf(world, { preregFile: writePrereg(world) }), world.deps))
      .rejects.toThrow(/重复/)
    expect(world.batchCalls()).toBe(0)
  })

  it("单候选输入（一个 --candidate-plan）不落 comparison.json，阈值仍是 α/3", async () => {
    const world = makeWorld({ a: frozenPlanOf(2203, "useSkill"), b: frozenPlanOf(1209, "playCard") })
    const single = parseOpeningProbeArgs([
      "--run-dir", world.evidenceDir,
      "--out", join(world.root, "probe-single"),
      "--candidate-plan", world.candidates[0]!.path,
      "--games", String(GAMES),
      "--seed-base", String(SEED_BASE),
      "--reuse-baseline",
    ])
    expect(single.candidatePlanFiles).toEqual([world.candidates[0]!.path])
    expect(single.candidatePlanFile).toBe(world.candidates[0]!.path)
    const result = await runOpeningProbe({ ...single, allowOpponentMismatch: true }, world.deps)
    expect(result.report.candidates).toHaveLength(1)
    expect(result.report.candidatesTested).toBe(1)
    expect(result.report.alphaAdjusted).toBeCloseTo(0.05 / 3, 12)
    expect(result.comparisonPath).toBeUndefined()
    expect(existsSync(join(world.root, "probe-single", "comparison.json"))).toBe(false)
  })
})
