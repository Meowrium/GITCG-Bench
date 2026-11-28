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
 * 纵向回归（零引擎、零 LLM）：8 局 evidence → probe 读满 → 原 2/8 封存 → 派生 reflect 输入。
 *
 * 背景：evidence 批的固定索引抽样会把 trace 裁到 2/8。若 probe 在裁剪**之后**才跑，它只能
 * 读到 2 局，报告 `seeds` 也随之只剩 2 个（旧实现把它伪写成预注册的 8 个，且 driver 校验
 * 直接判 failed、不派生 sidecar）。现口径：
 * - driver 对 probe-enabled 的 on 单元**延迟 evidence 封存**，probe 读完 8 局后用同一
 *   `archiveEvidenceBatch` 封存（同一 2/8 抽样与磁盘预算，正式 retainedTraceGames 仍 2）；
 * - 报告 `seeds` = **实际可读**证据种子（可为阶梯非空子集）；driver 校验接受子集并记录低 n；
 * - 每候选真实配对 n 由 `primary.pairs` / `flipGate.total` 决定，低 n 不会产生 mechanism 授权。
 *
 * 本文件用真实 `archiveEvidenceBatch` + 真实 `deriveReflectInput` + mocked 批跑/loader，
 * 覆盖顺序、封存结果与低 n 两条路径；不跑真实对局。
 */

import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import type { OpeningOutcomeRun, OpeningOutcomeRow } from "../../src/runtime/plan-oneshot/cli/opening-outcome-io.js"
import {
  runOpeningProbe,
  type OpeningProbeCliArgs,
  type OpeningProbeDeps,
} from "../../src/runtime/plan-oneshot/cli/run-plan-opening-probe.js"
import { archiveEvidenceBatch } from "./route-strength-storage.js"
import {
  deriveReflectInput,
  openingProbeReportIssues,
  openingProbeSeedCoverageOf,
  ROUTE_OPENING_PROBE_SIDE,
} from "./route-strength-opening-probe.js"

const SEED_BASE = 902000
const PARENT_PLAN = {
  version: "GamePlanV1",
  planId: "parent-plan",
  context: { deckCode: "own-deck", gameVersion: "v4.8.0" },
  opening: { chooseActive: [{ characterDefId: 1305, reason: "base" }], mulligan: [], reroll: [] },
  rules: [],
  phases: [],
  fallback: { policy: "baseline" },
}

function mockedRow(seed: number, firstActive: number, dealtR1: number): OpeningOutcomeRow {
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
    rounds: 5,
    basis: "mutations",
  }
}

function mockedRun(
  runDir: string,
  seedBase: number,
  firstActive: number,
  planId: string,
  games: number,
  deckCharacters: readonly number[],
): OpeningOutcomeRun {
  return {
    runDir,
    fileSide: 0,
    planFile: null,
    plan: null,
    planId,
    games: Array.from({ length: games }, (_, index) => ({
      seed: seedBase + index,
      gameDir: `game-${index}`,
      deckCharacterDefIds: [...deckCharacters],
      row: mockedRow(seedBase + index, firstActive, firstActive === 1305 ? 6 : 7),
    })),
    deckCharacterDefIds: [...deckCharacters],
    coverage: [],
    currentOpening: { chooseActiveDefIds: [1305], mulliganRuleCount: 0, reroll: null },
    warnings: [],
  }
}

function mockedDeps(input: {
  evidenceDir: string
  deckCharacters: readonly number[]
  /** 证据目录当前实际可读局数（模拟 storage 裁剪结果） */
  evidenceGames: () => number
  candidateGames: number
  /** 证据 run 的预注册局数（summary.games；裁剪后 summary 仍保留该值） */
  evidenceSummaryGames?: number
}): OpeningProbeDeps {
  return {
    // summary.games = 预注册证据局数；probe 的低 n 警告分母只认它，不认候选臂 --games。
    readEvidenceArtifacts: (async () => ({
      runDir: input.evidenceDir,
      summary: { games: input.evidenceSummaryGames ?? 8 },
      summarySide1: null,
      planSide0: null,
      planSide1: null,
    })) as unknown as OpeningProbeDeps["readEvidenceArtifacts"],
    loadPlanWithValidation: (async () => PARENT_PLAN) as unknown as OpeningProbeDeps["loadPlanWithValidation"],
    deriveGateEvidence: (() => ({
      side: 0,
      errors: [],
      warnings: [],
      opponentDeckCode: "opp-deck",
      opponentPlanFile: null,
      gameVersionCandidate: undefined,
      evidence: { seedBase: SEED_BASE },
    })) as unknown as OpeningProbeDeps["deriveGateEvidence"],
    resolveGateVersion: (() => ({ errors: [], warnings: [], declared: "v4.8.0", configCandidate: "v4.8.0" })) as unknown as OpeningProbeDeps["resolveGateVersion"],
    resolveBatchGameVersion: (() => ({ gameVersion: "v4.8.0", warnings: [] })) as unknown as OpeningProbeDeps["resolveBatchGameVersion"],
    assertOpponentAlignment: (() => undefined) as unknown as OpeningProbeDeps["assertOpponentAlignment"],
    loadOpeningOutcomeRun: (async (dir: string) => dir === input.evidenceDir
      ? mockedRun(dir, SEED_BASE, 1305, "parent-plan", input.evidenceGames(), input.deckCharacters)
      : mockedRun(dir, SEED_BASE, 1209, "candidate-arm-plan", input.candidateGames, input.deckCharacters)) as unknown as OpeningProbeDeps["loadOpeningOutcomeRun"],
    gateBatchConfigOf: (() => ({})) as unknown as OpeningProbeDeps["gateBatchConfigOf"],
    runPlanBatch: (async () => ({})) as unknown as OpeningProbeDeps["runPlanBatch"],
    relativePosixPath: ((_: string, path: string) => path) as unknown as OpeningProbeDeps["relativePosixPath"],
  }
}

function mockedArgs(input: { runDir: string; outDir: string; games?: number }): OpeningProbeCliArgs {
  return {
    runDir: input.runDir,
    outDir: input.outDir,
    side: null,
    planFile: null,
    sections: ["chooseActive"],
    games: input.games ?? 8,
    seedBase: null,
    maxCandidates: 2,
    concurrency: 1,
    traceSignatures: "lean",
    alpha: 0.05,
    force: false,
    allowOpponentMismatch: true,
    reuseBaseline: true,
    sidecarPath: null,
    preregFile: null,
    candidate: null,
  }
}

function expectationOf(games = 8): Parameters<typeof openingProbeReportIssues>[1] {
  return {
    parentPlanId: "parent-plan",
    side: ROUTE_OPENING_PROBE_SIDE,
    seedBase: SEED_BASE,
    seeds: Array.from({ length: 8 }, (_, index) => SEED_BASE + index),
    games,
    maxCandidates: 2,
    sections: ["chooseActive"],
  }
}

/** 写一个真实的 8 局 evidence 批目录（summary + game-* 的必需文件），供 archiveEvidenceBatch 真裁剪。 */
function writeEvidenceBatchFixture(batchDir: string, games: number): void {
  mkdirSync(batchDir, { recursive: true })
  const build = (flip: boolean): Record<string, unknown> => {
    const perGame = Array.from({ length: games }, (_, index) => ({
      gameDir: `game-${String(index).padStart(4, "0")}`,
      seed: SEED_BASE + index,
      planSide: (flip ? 1 - (index % 2) : index % 2) as 0 | 1,
      winner: (index % 3 === 0 ? null : index % 2) as 0 | 1 | null,
    }))
    const wins = perGame.filter((game) => game.winner !== null && game.winner === game.planSide).length
    const losses = perGame.filter((game) => game.winner !== null && game.winner !== game.planSide).length
    const draws = perGame.filter((game) => game.winner === null).length
    return { planId: "parent-plan", gameVersion: "v4.8.0", games, seedBase: SEED_BASE, alternateFirstPlayer: true, wins, losses, draws, perGame }
  }
  writeFileSync(join(batchDir, "summary.json"), JSON.stringify(build(false)), "utf8")
  writeFileSync(join(batchDir, "summary.side1.json"), JSON.stringify(build(true)), "utf8")
  for (let index = 0; index < games; index++) {
    const dir = join(batchDir, `game-${String(index).padStart(4, "0")}`)
    mkdirSync(dir, { recursive: true })
    for (const name of ["plan_trace.json", "plan_trace.side1.json", "game_state_log.json"]) {
      writeFileSync(join(dir, name), JSON.stringify({ index }), "utf8")
    }
  }
}

function readableGameDirs(batchDir: string): number {
  return readdirSync(batchDir).filter((name) => /^game-\d+$/.test(name)).length
}

describe("纵向回归：probe 先读满 8 局，再按原 2/8 封存", () => {
  it("报告 seeds=8 / paired n=8；随后 2/8 封存，派生输入只含 2 局，正式 retained=2 且幂等", async () => {
    const root = mkdtempSync(join(tmpdir(), "rs-probe-long-"))
    const evidenceDir = join(root, "evidence")
    writeEvidenceBatchFixture(evidenceDir, 8)
    const deps = mockedDeps({
      evidenceDir,
      deckCharacters: [1305, 1209],
      evidenceGames: () => readableGameDirs(evidenceDir),
      candidateGames: 8,
    })
    const probe = await runOpeningProbe(mockedArgs({ runDir: evidenceDir, outDir: join(root, "probe") }), deps)
    expect(probe.report.seeds).toEqual(expectationOf().seeds)
    expect(probe.report.warnings).toEqual([])
    const candidate = probe.report.candidates[0]!
    expect(candidate.flipGate.total).toBe(8)
    expect(candidate.primary.n).toBe(8)
    // 原存储抽样照旧：2/8，正式 evidence retained 不因 probe 改成 8
    const manifest = await archiveEvidenceBatch({
      batchDir: evidenceDir,
      planId: "parent-plan",
      opponentPlanId: "parent-plan",
      expectedGames: 8,
      sampleKey: "test/longitudinal",
    })
    expect(manifest.perGame.filter((game) => game.retained)).toHaveLength(2)
    expect(readdirSync(evidenceDir).filter((name) => /^game-\d+$/.test(name)).sort()).toEqual(["game-0000", "game-0001"])
    // 派生输入只包含封存后的证据（2 局）+ 旁档，不含已裁剪的 game-0002...
    const dest = join(root, "reflect-input")
    const options = {
      sourceDir: evidenceDir,
      destDir: dest,
      side: ROUTE_OPENING_PROBE_SIDE,
      reportPath: probe.jsonPath,
      sourceAttempt: 1,
      identity: { unitId: "A.on.k1.r2", generation: 2, parentPlanId: "parent-plan", attempt: 1 },
    } as const
    expect(deriveReflectInput(options)).toMatchObject({ action: "created" })
    const marker = JSON.parse(readFileSync(join(dest, "derived-input.json"), "utf8")) as { files: { path: string }[] }
    const gameDirs = [...new Set(marker.files.map((file) => file.path.split("/")[0]).filter((name) => name.startsWith("game-")))]
    expect(gameDirs.sort()).toEqual(["game-0000", "game-0001"])
    const stored = JSON.parse(readFileSync(join(evidenceDir, "storage-manifest.json"), "utf8")) as { perGame: { retained: boolean }[] }
    expect(stored.perGame.filter((game) => game.retained)).toHaveLength(2)
    // 幂等：同一报告/同一封存证据再派生 = reused
    expect(deriveReflectInput(options)).toMatchObject({ action: "reused" })
  })

  it("完整 8/8 + 候选臂 16 局：无 low-n warning（分母是证据阶梯，不是候选臂局数）", async () => {
    const root = mkdtempSync(join(tmpdir(), "rs-probe-full-"))
    const evidenceDir = join(root, "evidence")
    writeEvidenceBatchFixture(evidenceDir, 8)
    const deps = mockedDeps({
      evidenceDir,
      deckCharacters: [1305, 1209],
      evidenceGames: () => readableGameDirs(evidenceDir),
      candidateGames: 16,
      evidenceSummaryGames: 8,
    })
    const probe = await runOpeningProbe(mockedArgs({ runDir: evidenceDir, outDir: join(root, "probe"), games: 16 }), deps)
    expect(probe.report.seeds).toHaveLength(8)
    expect(probe.report.games).toBe(16)
    expect(probe.report.warnings).toEqual([])
    expect(probe.report.candidates[0]?.flipGate.total).toBe(8)
  })

  it("先封存再补跑（顺序不满足）：seeds=2 如实 low-n，校验接受实际可读子集，paired n=2 且不产生 mechanism 授权", async () => {
    const root = mkdtempSync(join(tmpdir(), "rs-probe-low-"))
    const evidenceDir = join(root, "evidence")
    writeEvidenceBatchFixture(evidenceDir, 8)
    await archiveEvidenceBatch({
      batchDir: evidenceDir,
      planId: "parent-plan",
      opponentPlanId: "parent-plan",
      expectedGames: 8,
      sampleKey: "test/low-n",
    })
    const deps = mockedDeps({
      evidenceDir,
      deckCharacters: [1305, 1209],
      evidenceGames: () => readableGameDirs(evidenceDir),
      candidateGames: 16,
    })
    const probe = await runOpeningProbe(mockedArgs({ runDir: evidenceDir, outDir: join(root, "probe"), games: 16 }), deps)
    expect(probe.report.seeds).toEqual([SEED_BASE, SEED_BASE + 1])
    expect(probe.report.warnings.join(" ")).toContain("only 2/8 pre-registered evidence seeds are readable")
    // 旧实现把候选臂局数当分母，写成 2/16；分母必须是证据阶梯（summary.games=8）
    expect(probe.report.warnings.join(" ")).not.toContain("2/16")
    expect(probe.report.warnings.join(" ")).toContain("candidate arms ran 16 seeds each")
    // driver 校验：实际可读子集 ∈ 预注册阶梯 ⇒ 有效；coverage 明示 low-n
    expect(openingProbeReportIssues(probe.report, expectationOf(16))).toEqual([])
    expect(openingProbeSeedCoverageOf(probe.report, expectationOf(16))).toMatchObject({ readable: 2, expected: 8, complete: false })
    const candidate = probe.report.candidates[0]!
    expect(candidate.flipGate.total).toBe(2)
    expect(candidate.primary.n).toBe(2)
    expect(["mechanism-shift", "mechanism-flag"]).not.toContain(candidate.verdict)
  })
})
