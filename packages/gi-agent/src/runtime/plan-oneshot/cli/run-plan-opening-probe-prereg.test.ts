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
 * `plan:opening-probe` 的**预注册通道**单测（零引擎、零对局）：
 *
 * 1. `--candidate chooseActive:<defId>` 的解析与"恰好 1 个候选"构造；
 * 2. 预注册 × run 身份不符 ⇒ **在任何臂开跑之前** fail-fast（runPlanBatch 一次都不调）；
 * 3. 身份相符 ⇒ 报告记录 `endpointProvenance=prereg`、预注册 sha256、冻结字段，
 *    且主端点真的取自预注册（而不是写死的 dealtR1）；
 * 4. 候选不在证据牌组 / 等于当前首发 ⇒ fail-fast（no-op 候选不许跑）。
 */

import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  chooseActiveEntriesOf,
  parseCandidateArg,
  runOpeningProbe,
  type OpeningProbeCliArgs,
  type OpeningProbeDeps,
} from "./run-plan-opening-probe.js"
import { OPENING_PREREG_SCHEMA } from "../opening-prereg.js"
import { OPENING_PROBE_SCHEMA, type OpeningProbeReport } from "../opening-probe.js"
import type { OpeningOutcomeRow } from "../opening-outcome.js"
import type { OpeningOutcomeRun } from "./opening-outcome-io.js"

// ── 最小 mocked 世界 ──────────────────────────────────────────────────

const PARENT_PLAN = {
  version: "GamePlanV1",
  planId: "parent-plan",
  context: { deckCode: "own-deck", gameVersion: "v4.8.0" },
  opening: { chooseActive: [{ characterDefId: 1305, reason: "base" }], mulligan: [], reroll: [] },
  rules: [],
  phases: [],
  fallback: { policy: "baseline" },
}

const OPPONENT_PLAN = { ...PARENT_PLAN, planId: "opp-plan" }

function row(seed: number, firstActive: number): OpeningOutcomeRow {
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
      chongyunEInR2: firstActive === 2203 ? 1 : 0,
      frostFieldAtR3Start: 1,
      sayuWolfBeforeR3: 0,
      sayuDealtThroughR3: 4,
      freezeR2R3: 0,
      yelanBurstByT2End: 0,
      notes: [],
    },
  } as OpeningOutcomeRow
}

function runOf(runDir: string, seedBase: number, firstActive: number, planId: string): OpeningOutcomeRun {
  return {
    runDir,
    fileSide: 0,
    planFile: null,
    plan: null,
    planId,
    games: [0, 1].map((index) => ({
      seed: seedBase + index,
      gameDir: `game-${index}`,
      deckCharacterDefIds: [1305, 1209, 2203],
      row: row(seedBase + index, firstActive),
    })),
    deckCharacterDefIds: [1305, 1209, 2203],
    coverage: [],
    currentOpening: { chooseActiveDefIds: [1305], mulliganRuleCount: 0, reroll: null },
    warnings: [],
  }
}

interface MockWorld {
  evidenceDir: string
  seedBase: number
  batchCalls: () => number
  deps: OpeningProbeDeps
}

function makeWorld(evidenceDir: string, seedBase: number): MockWorld {
  let calls = 0
  const deps: OpeningProbeDeps = {
    readEvidenceArtifacts: (async () => ({})) as unknown as OpeningProbeDeps["readEvidenceArtifacts"],
    loadPlanWithValidation: (async (file: string) => (file.endsWith("opp.json") ? OPPONENT_PLAN : PARENT_PLAN)) as unknown as OpeningProbeDeps["loadPlanWithValidation"],
    deriveGateEvidence: (() => ({
      side: 0,
      errors: [],
      warnings: [],
      opponentDeckCode: "opp-deck",
      opponentPlanFile: join(evidenceDir, "..", "opp.json"),
      gameVersionCandidate: undefined,
      evidence: { seedBase },
    })) as unknown as OpeningProbeDeps["deriveGateEvidence"],
    resolveGateVersion: (() => ({ errors: [], warnings: [], declared: "v4.8.0", configCandidate: "v4.8.0" })) as unknown as OpeningProbeDeps["resolveGateVersion"],
    resolveBatchGameVersion: (() => ({ gameVersion: "v4.8.0", warnings: [] })) as unknown as OpeningProbeDeps["resolveBatchGameVersion"],
    assertOpponentAlignment: (() => undefined) as unknown as OpeningProbeDeps["assertOpponentAlignment"],
    loadOpeningOutcomeRun: (async (dir: string) => dir === evidenceDir
      ? runOf(evidenceDir, seedBase, 1305, "parent-plan")
      : runOf(dir, seedBase, 2203, "candidate-arm-plan")) as unknown as OpeningProbeDeps["loadOpeningOutcomeRun"],
    gateBatchConfigOf: (() => ({})) as unknown as OpeningProbeDeps["gateBatchConfigOf"],
    runPlanBatch: (async () => {
      calls++
      return {}
    }) as unknown as OpeningProbeDeps["runPlanBatch"],
    relativePosixPath: ((_: string, path: string) => path) as unknown as OpeningProbeDeps["relativePosixPath"],
  }
  return { evidenceDir, seedBase, batchCalls: () => calls, deps }
}

function preregOf(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: OPENING_PREREG_SCHEMA,
    experimentId: "route-opening-human-hypotheses-20261103",
    unitId: "A",
    section: "chooseActive",
    primary: { endpoint: "dealtThroughR3", preferred: "higher", rationale: "cumulative damage through round 3" },
    secondary: [
      { endpoint: "dealtR1", preferred: "higher", rationale: "secondary only" },
      { endpoint: "chongyunEInR2", preferred: "higher", rationale: "T2 re-cast" },
    ],
    candidate: { section: "chooseActive", defId: 2203 },
    planId: "parent-plan",
    planFile: "p.json",
    opponentPlanId: "opp-plan",
    opponentKind: "plan",
    gameVersion: "v4.8.0",
    seedBase: 901000,
    games: 2,
    alpha: 0.05,
    stopRule: "no retry",
    humanHypothesis: "hypothesis A",
    ...over,
  }
}

function argsOf(root: string, evidenceDir: string, over: Partial<OpeningProbeCliArgs> = {}): OpeningProbeCliArgs {
  return {
    runDir: evidenceDir,
    outDir: join(root, "probe"),
    side: null,
    planFile: null,
    sections: ["chooseActive"],
    games: 2,
    seedBase: 901000,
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
    candidatePlanFile: null,
    ...over,
  }
}

function tempWorld(): { root: string; world: MockWorld } {
  const root = mkdtempSync(join(tmpdir(), "rs-openprobe-prereg-"))
  const evidenceDir = join(root, "evidence")
  mkdirSync(evidenceDir, { recursive: true })
  writeFileSync(join(root, "opp.json"), JSON.stringify(OPPONENT_PLAN), "utf-8")
  return { root, world: makeWorld(evidenceDir, 901000) }
}

// ── 用例 ──────────────────────────────────────────────────────────────

describe("parseCandidateArg", () => {
  it("chooseActive:<defId> 合法；其他节/畸形串拒绝", () => {
    expect(parseCandidateArg("chooseActive:2203")).toEqual({ section: "chooseActive", defId: 2203 })
    expect(() => parseCandidateArg("mulligan:2203")).toThrow(/只接受 chooseActive/)
    expect(() => parseCandidateArg("chooseActive:abc")).toThrow(/只接受 chooseActive/)
    expect(() => parseCandidateArg("2203")).toThrow(/只接受 chooseActive/)
  })
})

describe("chooseActiveEntriesOf（预注册候选与机械枚举同一构造）", () => {
  it("同 defId ⇒ 逐字段相同的 entries（同内容 ⇒ 同 planId）", () => {
    const viaHelper = chooseActiveEntriesOf(PARENT_PLAN as unknown as Record<string, unknown>, 2203)
    expect(viaHelper).not.toBeNull()
    expect((viaHelper as Record<string, unknown>[])[0]?.characterDefId).toBe(2203)
    // 只换首发条目：mulligan/reroll 不属于该节，entries 只含 chooseActive
    expect((viaHelper as unknown[]).length).toBe(1)
  })
})

describe("预注册 × run 身份（fail-fast，零对局）", () => {
  it("seedBase 不符 ⇒ 抛错且 runPlanBatch 一次都没调", async () => {
    const { root, world } = tempWorld()
    const preregPath = join(root, "prereg-mismatch.json")
    writeFileSync(preregPath, JSON.stringify(preregOf({ seedBase: 999999 })), "utf-8")
    await expect(runOpeningProbe(
      argsOf(root, world.evidenceDir, { preregFile: preregPath, candidate: "chooseActive:2203" }),
      world.deps,
    )).rejects.toThrow(/身份不匹配/)
    expect(world.batchCalls()).toBe(0)
  })

  it("对手 planId 不符 ⇒ 抛错且零对局", async () => {
    const { root, world } = tempWorld()
    const preregPath = join(root, "prereg-opp.json")
    writeFileSync(preregPath, JSON.stringify(preregOf({ opponentPlanId: "someone-else" })), "utf-8")
    await expect(runOpeningProbe(
      argsOf(root, world.evidenceDir, { preregFile: preregPath, candidate: "chooseActive:2203" }),
      world.deps,
    )).rejects.toThrow(/对手计划 planId/)
    expect(world.batchCalls()).toBe(0)
  })

  it("--candidate 与预注册候选不一致 ⇒ 抛错且零对局", async () => {
    const { root, world } = tempWorld()
    const preregPath = join(root, "prereg-cand.json")
    writeFileSync(preregPath, JSON.stringify(preregOf()), "utf-8")
    await expect(runOpeningProbe(
      argsOf(root, world.evidenceDir, { preregFile: preregPath, candidate: "chooseActive:1209" }),
      world.deps,
    )).rejects.toThrow(/候选集合已冻结/)
    expect(world.batchCalls()).toBe(0)
  })

  it("候选等于当前首发（no-op）/ 不在牌组 ⇒ 抛错", async () => {
    const { root, world } = tempWorld()
    const preregPath = join(root, "prereg-noop.json")
    writeFileSync(preregPath, JSON.stringify(preregOf({ candidate: { section: "chooseActive", defId: 1305 } })), "utf-8")
    await expect(runOpeningProbe(
      argsOf(root, world.evidenceDir, { preregFile: preregPath, candidate: "chooseActive:1305" }),
      world.deps,
    )).rejects.toThrow(/no-op/)
    const outside = join(root, "prereg-outside.json")
    writeFileSync(outside, JSON.stringify(preregOf({ candidate: { section: "chooseActive", defId: 9999 } })), "utf-8")
    await expect(runOpeningProbe(
      argsOf(root, world.evidenceDir, { preregFile: outside, candidate: "chooseActive:9999" }),
      world.deps,
    )).rejects.toThrow(/不在证据 run 的牌组角色/)
    expect(world.batchCalls()).toBe(0)
  })
})

describe("预注册通道的成功路径（报告自证）", () => {
  it("报告记录 provenance/sha256/冻结字段；主端点取自预注册而非写死的 dealtR1", async () => {
    const { root, world } = tempWorld()
    const preregPath = join(root, "prereg-ok.json")
    const raw = JSON.stringify(preregOf())
    writeFileSync(preregPath, raw, "utf-8")
    const result = await runOpeningProbe(
      argsOf(root, world.evidenceDir, { preregFile: preregPath, candidate: "chooseActive:2203" }),
      world.deps,
    )
    const report: OpeningProbeReport = result.report
    expect(report.version).toBe(OPENING_PROBE_SCHEMA)
    expect(report.endpointProvenance).toBe("prereg")
    expect(report.candidateSource).toBe("prereg-override")
    expect(report.opponentPlanId).toBe("opp-plan")
    expect(report.prereg?.sha256).toBe(createHash("sha256").update(raw).digest("hex"))
    expect(report.prereg?.frozen).toContain("primary")
    expect(report.prereg?.stopRule).toBe("no retry")
    expect(report.candidates).toHaveLength(1)
    const candidate = report.candidates[0]!
    expect(candidate.label).toBe("chooseActive-2203")
    expect(candidate.primary.endpoint).toBe("dealtThroughR3")
    expect(candidate.secondary.map((s) => s.endpoint)).toEqual(["dealtR1", "chongyunEInR2"])
    expect(world.batchCalls()).toBe(1)
  })
})

describe("两阶段（P0-2）：单字段候选的确认期", () => {
  it("phase=confirmation ⇒ 报告落 phase/llmSessions=0，预注册冻结字段含 phase/explorationSeeds", async () => {
    const { root, world } = tempWorld()
    const preregPath = join(root, "prereg-confirmation.json")
    writeFileSync(preregPath, JSON.stringify(preregOf({ phase: "confirmation", explorationSeeds: [900000, 900001] })), "utf-8")
    const result = await runOpeningProbe(
      argsOf(root, world.evidenceDir, { preregFile: preregPath, candidate: "chooseActive:2203" }),
      world.deps,
    )
    expect(result.report.phase).toBe("confirmation")
    expect(result.report.llmSessions).toBe(0)
    expect(result.report.prereg?.phase).toBe("confirmation")
    expect(result.report.prereg?.explorationSeeds).toEqual([900000, 900001])
    expect(result.report.prereg?.frozen).toContain("phase")
    expect(result.report.prereg?.frozen).toContain("explorationSeeds")
    expect(world.batchCalls()).toBe(1)
  })

  it("phase=confirmation 种子与探索种子重叠 ⇒ 跑前拒绝、零对局", async () => {
    const { root, world } = tempWorld()
    const preregPath = join(root, "prereg-overlap.json")
    writeFileSync(preregPath, JSON.stringify(preregOf({ phase: "confirmation", explorationSeeds: [901000, 901001] })), "utf-8")
    await expect(runOpeningProbe(
      argsOf(root, world.evidenceDir, { preregFile: preregPath, candidate: "chooseActive:2203" }),
      world.deps,
    )).rejects.toThrow(/重叠/)
    expect(world.batchCalls()).toBe(0)
  })

  it("phase=exploration ⇒ 报告标探索期；旧单阶段报告无 phase 键（默认兼容）", async () => {
    const { root, world } = tempWorld()
    const exploration = join(root, "prereg-exploration.json")
    writeFileSync(exploration, JSON.stringify(preregOf({ phase: "exploration" })), "utf-8")
    const explored = await runOpeningProbe(
      argsOf(root, world.evidenceDir, { preregFile: exploration, candidate: "chooseActive:2203" }),
      world.deps,
    )
    expect(explored.report.phase).toBe("exploration")
    const legacyPath = join(root, "prereg-legacy.json")
    writeFileSync(legacyPath, JSON.stringify(preregOf()), "utf-8")
    const legacyResult = await runOpeningProbe(
      argsOf(join(root, "legacy"), world.evidenceDir, { preregFile: legacyPath, candidate: "chooseActive:2203" }),
      world.deps,
    )
    expect(legacyResult.report.phase).toBeUndefined()
    expect(legacyResult.report.llmSessions).toBeUndefined()
  })
})
