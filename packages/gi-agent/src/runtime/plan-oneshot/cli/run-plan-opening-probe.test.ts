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
 * plan:opening-probe CLI 的**纯零件**单测（机械候选枚举 / 端点投影 / 参数解析 /
 * plan.side<N>.json 槽位命名）——不跑对局、不碰 run 目录（e2e 留给取证跑）。
 *
 * 候选枚举的纪律（设计 §3.2 步骤 1「候选生成无需 LLM」）：候选只来自**牌组角色全集 /
 * 留牌条目 / keepElements** 三处机械来源，条目形态 = 基线条目只换一个字段。
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  DEFAULT_OPENING_PROBE_DEPS,
  endpointPairsOf,
  endpointValueOf,
  enumerateOpeningCandidates,
  OpeningProbeNoCandidateError,
  OPENING_PROBE_USAGE,
  parseOpeningProbeArgs,
  planSlotFileNameOf,
  renderOpeningProbeMarkdown,
  runOpeningProbe,
  runOpeningProbeCli,
  type OpeningProbeCliArgs,
  type OpeningProbeDeps,
} from "./run-plan-opening-probe.js"
import { openingEntriesSha256Of } from "../opening-candidate.js"
import { OPENING_PROBE_BLOCKED_FILE, OPENING_PROBE_SCHEMA } from "../opening-probe-contract.js"
import { OPENING_PROBE_GUARDS, type OpeningProbeReport } from "../opening-probe.js"
import type { OpeningOutcomeRow } from "../opening-outcome.js"
import { openingReadsOfTrace, type OpeningOutcomeRun } from "./opening-outcome-io.js"

const plan = {
  version: "GamePlanV1",
  opening: {
    chooseActive: [{ characterDefId: 1305, reason: "基线" }],
    mulligan: [
      { keep: { cardDefId: 3101 }, reason: "留 A" },
      { keep: { cardTag: "weapon" }, reason: "留武器" },
      { toss: { cardDefId: 3201 }, reason: "换 B" },
    ],
    reroll: [{ keepElements: ["pyro", "hydro", "omni"], minKeep: 2, reason: "留水火" }],
  },
}

describe("parseOpeningProbeArgs", () => {
  it("缺省 = 只查 chooseActive / n=16 / lean / α=0.05 / 候选上限 3", () => {
    const args = parseOpeningProbeArgs(["--run-dir", "r", "--out", "o"])
    expect(args).toMatchObject({
      runDir: "r",
      outDir: "o",
      side: null,
      planFile: null,
      sections: ["chooseActive"],
      games: 16,
      seedBase: null,
      maxCandidates: 3,
      concurrency: 4,
      traceSignatures: "lean",
      alpha: 0.05,
      sidecarPath: null,
    })
  })

  it("--sections 接受逗号分隔子集（去重保序），非法节 fail-fast", () => {
    expect(parseOpeningProbeArgs(["--run-dir", "r", "--out", "o", "--sections", "reroll,mulligan,reroll"]).sections)
      .toEqual(["reroll", "mulligan"])
    expect(() => parseOpeningProbeArgs(["--run-dir", "r", "--out", "o", "--sections", "opening"])).toThrow(/chooseActive\/mulligan\/reroll/)
  })

  it("未知旗标 / 缺必需旗标 fail-fast（不静默退化）", () => {
    expect(() => parseOpeningProbeArgs(["--run-dir", "r", "--out", "o", "--gamse", "8"])).toThrow(/未知参数/)
    expect(() => parseOpeningProbeArgs(["--out", "o"])).toThrow(/--run-dir/)
    expect(() => parseOpeningProbeArgs(["--run-dir", "r"])).toThrow(/--out/)
    expect(() => parseOpeningProbeArgs(["--run-dir", "r", "--out", "o", "--games", "0"])).toThrow(/正整数/)
    expect(OPENING_PROBE_USAGE).toContain("mechanism-shift")
  })

  it("plan.side<N>.json 槽位名与 batch-runner 的归档命名一致", () => {
    expect(planSlotFileNameOf(0)).toBe("plan.side0.json")
    expect(planSlotFileNameOf(1)).toBe("plan.side1.json")
  })
})

describe("enumerateOpeningCandidates（机械枚举，零 LLM）", () => {
  it("chooseActive：候选 = 牌组其余角色，条目形态 = 基线首条只换 characterDefId（保留 when）", () => {
    const withWhen = {
      opening: { ...plan.opening, chooseActive: [{ when: [], characterDefId: 1305, reason: "基线" }] },
    }
    const specs = enumerateOpeningCandidates({
      section: "chooseActive",
      plan: withWhen,
      deckCharacterDefIds: [1305, 1209, 1111],
      maxCandidates: 3,
    })
    expect(specs.map((s) => s.label)).toEqual(["chooseActive-1209", "chooseActive-1111"])
    expect(specs[0]?.entries).toEqual([{ when: [], characterDefId: 1209, reason: specs[0]?.entries && (specs[0]?.entries[0] as { reason: string }).reason }])
    expect((specs[0]?.entries[0] as { when: unknown[] }).when).toEqual([])
    expect(specs[0]?.reason).toContain("mechanical candidate enumeration")
  })

  it("chooseActive：maxCandidates 上限即截断（每候选 ≈26 秒机时，设计 §3.2）", () => {
    const specs = enumerateOpeningCandidates({
      section: "chooseActive",
      plan,
      deckCharacterDefIds: [1305, 1209, 1111, 1501],
      maxCandidates: 2,
    })
    expect(specs).toHaveLength(2)
  })

  it("mulligan：低维变体 = 逐条删掉一个 keep 规则（toss 规则不参与）", () => {
    const specs = enumerateOpeningCandidates({ section: "mulligan", plan, deckCharacterDefIds: [], maxCandidates: 5 })
    expect(specs.map((s) => s.value)).toEqual(["drop keep 3101", "drop keep weapon"])
    expect((specs[0]?.entries as unknown[]).length).toBe(2)
    // 删掉第一条 ⇒ 剩下 [keep weapon, toss 3201]
    expect((specs[0]?.entries[0] as { keep: unknown }).keep).toEqual({ cardTag: "weapon" })
  })

  it("reroll：变体 = 从首条规则 keepElements 里去掉一个元素（全删 ⇒ 只剩万能骰）", () => {
    const specs = enumerateOpeningCandidates({ section: "reroll", plan, deckCharacterDefIds: [], maxCandidates: 5 })
    expect(specs.map((s) => s.label)).toEqual([
      "reroll-keep-without-pyro",
      "reroll-keep-without-hydro",
      "reroll-keep-without-omni",
    ])
    expect((specs[2]?.entries[0] as { keepElements: string[] }).keepElements).toEqual(["pyro", "hydro"])
  })

  it("chooseActive（r0 单条）：候选 = 单条首发的替换，基线对象不被改写", () => {
    const r0 = { opening: { chooseActive: [{ characterDefId: 1305, reason: "基线" }] } }
    const before = JSON.stringify(r0)
    const specs = enumerateOpeningCandidates({ section: "chooseActive", plan: r0, deckCharacterDefIds: [1305, 1209], maxCandidates: 3 })
    expect(specs).toHaveLength(1)
    expect(specs[0]?.entries).toEqual([{ characterDefId: 1209, reason: specs[0]?.entries && (specs[0]?.entries[0] as { reason: string }).reason }])
    // 枚举只读基线：不把候选写回/改写到传入的计划对象
    expect(JSON.stringify(r0)).toBe(before)
    // 候选与基线只差预注册字段（characterDefId + reason）
    const first = specs[0]?.entries[0] as Record<string, unknown>
    expect(Object.keys(first).sort()).toEqual(["characterDefId", "reason"])
  })

  it("chooseActive（多代条件序列）：只干预首条，其余 fallback / 条件条目逐字段保留", () => {
    const multigen = {
      opening: {
        chooseActive: [
          { when: [{ field: "self.diceTotal", op: ">=", value: 3 }], characterDefId: 1305, reason: "首条：有 3 骰才首发" },
          { when: [{ field: "self.handCount", op: ">=", value: 5 }], characterDefId: 1111, reason: "次条：手牌多则换" },
          { characterDefId: 1302, reason: "兜底首发" },
        ],
      },
    }
    // 只排除**首发条目**的角色（换成同一个是 no-op）；1111/1302 虽然出现在后两条里，
    // 仍可作为「把首发改成它」的候选（F15）。
    const fromTail = enumerateOpeningCandidates({ section: "chooseActive", plan: multigen, deckCharacterDefIds: [1305, 1111, 1302], maxCandidates: 3 })
    expect(fromTail.map((spec) => spec.label)).toEqual(["chooseActive-1111", "chooseActive-1302"])
    expect((fromTail[0]?.entries as unknown[]).length).toBe(3)
    expect((fromTail[0]?.entries as Record<string, unknown>[])[2]).toEqual(multigen.opening.chooseActive[2])
    // 牌组还有一个全新角色时，按牌组顺序枚举（1209 排在 1111/1302 之前）
    const specs = enumerateOpeningCandidates({ section: "chooseActive", plan: multigen, deckCharacterDefIds: [1305, 1209, 1111, 1302], maxCandidates: 1 })
    expect(specs).toHaveLength(1)
    const entries = specs[0]?.entries as Record<string, unknown>[]
    expect(entries).toHaveLength(3)
    // 条件序列逐字段保留（含判定字段与 when），顺序不变
    expect(entries[1]).toEqual(multigen.opening.chooseActive[1])
    expect(entries[2]).toEqual(multigen.opening.chooseActive[2])
    // 首条只换 characterDefId + reason，when 原样
    expect(entries[0]?.characterDefId).toBe(1209)
    expect(entries[0]?.when).toEqual(multigen.opening.chooseActive[0]?.when)
    expect(entries[0]?.reason).toBe("(plan:opening-probe candidate) first active = 1209; mechanically enumerated from the deck roster, no LLM")
  })

  it("chooseActive 候选的 entries 摘要稳定：同内容键序无关，不同首发角色必不同", () => {
    const planA = { opening: { chooseActive: [{ characterDefId: 1305, reason: "基线" }, { characterDefId: 1302, reason: "兜底" }] } }
    const specs = enumerateOpeningCandidates({ section: "chooseActive", plan: planA, deckCharacterDefIds: [1209, 1111], maxCandidates: 2 })
    expect(specs).toHaveLength(2)
    const digestOf = (values: unknown[]): string => openingEntriesSha256Of(values)
    const first = specs[0]?.entries as unknown[]
    expect(digestOf(first)).toBe(openingEntriesSha256Of(specs[0]?.entries))
    // 键序不同但内容相同 ⇒ canonical JSON 摘要相同
    const reordered = (first as Record<string, unknown>[]).map((entry) => Object.fromEntries(Object.entries(entry).reverse()))
    expect(openingEntriesSha256Of(reordered)).toBe(openingEntriesSha256Of(first))
    // 不同首发角色 ⇒ 不同摘要
    expect(openingEntriesSha256Of(specs[1]?.entries)).not.toBe(digestOf(first))
  })

  it("畸形/缺 opening ⇒ 空候选（上层 fail-fast、不落产物）", () => {
    expect(enumerateOpeningCandidates({ section: "chooseActive", plan: {}, deckCharacterDefIds: [1], maxCandidates: 3 })).toEqual([])
    expect(enumerateOpeningCandidates({ section: "reroll", plan: { opening: {} }, deckCharacterDefIds: [], maxCandidates: 3 })).toEqual([])
  })
})

describe("端点投影与配对", () => {
  const row = (winner: 0 | 1 | null, dealtR1: number | null, side: 0 | 1 = 0): OpeningOutcomeRow => ({
    side,
    firstActiveDefId: 1305,
    firstActiveEntityId: 101,
    hurtR1: 2,
    dealtR1: dealtR1 as number,
    actHpEndR1: 8,
    actDefEndR1: 1305,
    diceLeftR1: 1,
    diceUsableR1: 1,
    diceFacesR1: [3],
    leftFieldRound: null,
    defeatedRound: null,
    keptCardsPlayedR1: 1,
    mulliganTossedDefIds: [],
    mulliganTossedCount: 0,
    actionsR1: 9,
    winner,
    rounds: 5,
    basis: "mutations",
    mechanics: {
      dealtThroughR3: 0,
      dealtByRound: [0, 0, 0],
      chongyunEInR2: null,
      frostFieldAtR3Start: null,
      sayuWolfBeforeR3: 0,
      sayuDealtThroughR3: 0,
      freezeR2R3: null,
      yelanBurstByT2End: null,
      notes: [],
    },
  })

  it("winner 端点按 0.5 记分投影成 1/0（判据侧恒以本侧视角比较 winner）", () => {
    expect(endpointValueOf(row(0, 6), "winner")).toBe(1)
    expect(endpointValueOf(row(1, 6), "winner")).toBe(0)
    expect(endpointValueOf(row(null, 6), "winner")).toBeNull()
    expect(endpointValueOf(row(0, 6), "dealtR1")).toBe(6)
  })

  it("配对按 seed；缺种子或缺读数**剔除并计数**（不静默当 0）", () => {
    const base = [
      { seed: 1, row: row(0, 6) },
      { seed: 2, row: row(0, 7) },
      { seed: 3, row: row(0, null) },
      { seed: 4, row: row(0, 5) },
    ]
    const cand = [
      { seed: 1, row: row(0, 7) },
      { seed: 2, row: row(0, 5) },
      { seed: 3, row: row(0, 6) },
    ]
    const { pairs, dropped } = endpointPairsOf(base, cand, "dealtR1")
    expect(pairs).toEqual([
      { seed: 1, base: 6, candidate: 7 },
      { seed: 2, base: 7, candidate: 5 },
    ])
    expect(dropped).toBe(2)
  })
})

describe("renderOpeningProbeMarkdown（口径护栏）", () => {
  it("头部带判定词汇/纪律/端点预算/证据溯源；臂 config 可复跑一行", () => {
    const mdDir = renderOpeningProbeMarkdown({
      version: "OpeningProbeV1",
      runDir: "runs/x",
      side: 0,
      planFile: "plans/p.json",
      planId: "abc",
      gameVersion: "v4.8.0",
      seedBase: 1,
      games: 8,
      seeds: [1],
    baselineSource: "fresh-arm",
      sections: ["chooseActive"],
      currentOpening: { chooseActiveDefIds: [1305], mulliganRuleCount: 0, reroll: null },
      baseline: {
        profile: { games: 1, wins: 1, losses: 0, rows: [], cohorts: [], bases: ["mutations"] },
        coverage: [],
      },
      candidates: [],
      endpointsTested: 0,
      alpha: 0.05,
      alphaAdjusted: 0.05 / 3,
      strengthReadout: { endpoint: "winner", n: 0, meanHalfScore: null, sd: null, mde80HalfScore: null },
      guards: OPENING_PROBE_GUARDS,
      warnings: [],
    } satisfies OpeningProbeReport)
    expect(mdDir).toContain("mechanism-shift / mechanism-flag / no-shift / no-flip / insufficient")
    expect(mdDir).toContain("刻意不含 adopt/reject")
    expect(mdDir).toContain("Bonferroni α/3 = 0.0167")
    expect(mdDir).toContain("plan:batch config")
    expect(mdDir).toContain("counterfactual candidates: none")
  })
})

describe("openingReadsOfTrace（trace → opening 决策读数口径）", () => {
  const traceOf = (entries: unknown[]) => ({ entries } as unknown as Parameters<typeof openingReadsOfTrace>[0])

  it("playedCardDefIdsR1 **只收 playCard**（调和是弃牌不是打出；declareEnd 不算牌）", () => {
    const reads = openingReadsOfTrace(traceOf([
      { method: "chooseActive", round: 0, chosen: { actionCase: "switchActive", targetDefId: 1305 } },
      { method: "switchHands", round: 0, chosen: { actionCase: "switchHands", removedDefIds: [3102] } },
      { method: "action", round: 1, chosen: { actionCase: "playCard", cardDefId: 3101 } },
      { method: "action", round: 1, chosen: { actionCase: "elementalTuning", cardDefId: 3103 } },
      { method: "action", round: 1, chosen: { actionCase: "declareEnd" } },
      { method: "action", round: 2, chosen: { actionCase: "playCard", cardDefId: 3999 } },
    ]))
    expect(reads.firstActiveDefId).toBe(1305)
    expect(reads.mulliganTossedDefIds).toEqual([3102])
    expect(reads.playedCardDefIdsR1).toEqual([3101])
    expect(reads.actionsR1).toBe(3)
  })

  it("缺 chooseActive/switchHands ⇒ null（不可得，不得当 0/空集）", () => {
    const reads = openingReadsOfTrace(traceOf([{ method: "action", round: 1, chosen: { actionCase: "useSkill" } }]))
    expect(reads.firstActiveDefId).toBeNull()
    expect(reads.mulliganTossedDefIds).toBeNull()
    expect(reads.playedCardDefIdsR1).toEqual([])
  })
})


// ── mocked 全链路（零引擎、零对局）：报告 entries/摘要，与 no-candidate 阻塞落盘 ─────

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
    mechanics: {
      dealtThroughR3: 0,
      dealtByRound: [0, 0, 0],
      chongyunEInR2: null,
      frostFieldAtR3Start: null,
      sayuWolfBeforeR3: 0,
      sayuDealtThroughR3: 0,
      freezeR2R3: null,
      yelanBurstByT2End: null,
      notes: [],
    },
  }
}

function mockedRun(runDir: string, seedBase: number, firstActive: number, planId: string, deckCharacters: readonly number[]): OpeningOutcomeRun {
  return {
    runDir,
    fileSide: 0,
    planFile: null,
    plan: null,
    planId,
    games: [0, 1].map((index) => ({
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

const PARENT_PLAN = {
  version: "GamePlanV1",
  planId: "parent-plan",
  context: { deckCode: "own-deck", gameVersion: "v4.8.0" },
  opening: { chooseActive: [{ characterDefId: 1305, reason: "base" }], mulligan: [], reroll: [] },
  rules: [],
  phases: [],
  fallback: { policy: "baseline" },
}

/** 只替换读盘/跑批入口的 deps；纯函数（枚举 / 判定 / 报告装配）仍走真实实现。 */
function mockedDeps(input: { evidenceDir: string; seedBase: number; deckCharacters: readonly number[] }): OpeningProbeDeps {
  const evidence = (): OpeningOutcomeRun => mockedRun(input.evidenceDir, input.seedBase, 1305, "parent-plan", input.deckCharacters)
  return {
    readEvidenceArtifacts: (async () => ({})) as unknown as OpeningProbeDeps["readEvidenceArtifacts"],
    loadPlanWithValidation: (async () => PARENT_PLAN) as unknown as OpeningProbeDeps["loadPlanWithValidation"],
    deriveGateEvidence: (() => ({
      side: 0,
      errors: [],
      warnings: [],
      opponentDeckCode: "opp-deck",
      opponentPlanFile: null,
      gameVersionCandidate: undefined,
      evidence: { seedBase: input.seedBase },
    })) as unknown as OpeningProbeDeps["deriveGateEvidence"],
    resolveGateVersion: (() => ({ errors: [], warnings: [], declared: "v4.8.0", configCandidate: "v4.8.0" })) as unknown as OpeningProbeDeps["resolveGateVersion"],
    resolveBatchGameVersion: (() => ({ gameVersion: "v4.8.0", warnings: [] })) as unknown as OpeningProbeDeps["resolveBatchGameVersion"],
    assertOpponentAlignment: (() => undefined) as unknown as OpeningProbeDeps["assertOpponentAlignment"],
    loadOpeningOutcomeRun: (async (dir: string) => dir === input.evidenceDir
      ? evidence()
      : mockedRun(dir, input.seedBase, 1209, "candidate-arm-plan", input.deckCharacters)) as unknown as OpeningProbeDeps["loadOpeningOutcomeRun"],
    gateBatchConfigOf: (() => ({})) as unknown as OpeningProbeDeps["gateBatchConfigOf"],
    runPlanBatch: (async () => ({})) as unknown as OpeningProbeDeps["runPlanBatch"],
    relativePosixPath: ((_: string, path: string) => path) as unknown as OpeningProbeDeps["relativePosixPath"],
  }
}

function mockedArgs(input: { runDir: string; outDir: string; maxCandidates: number }): OpeningProbeCliArgs {
  return {
    runDir: input.runDir,
    outDir: input.outDir,
    side: null,
    planFile: null,
    sections: ["chooseActive"],
    games: 2,
    seedBase: null,
    maxCandidates: input.maxCandidates,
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
  }
}

describe("runOpeningProbe（mocked batch/loader；零引擎）", () => {
  it("报告的每个候选都落 entries + 自洽 entriesSha256（首改闸的绑定对象）", async () => {
    const root = mkdtempSync(join(tmpdir(), "rs-openprobe-"))
    const evidenceDir = join(root, "evidence")
    mkdirSync(evidenceDir, { recursive: true })
    const outDir = join(root, "probe")
    const result = await runOpeningProbe(
      mockedArgs({ runDir: evidenceDir, outDir, maxCandidates: 2 }),
      mockedDeps({ evidenceDir, seedBase: 901000, deckCharacters: [1305, 1209] }),
    )
    const report = result.report
    expect(report.version).toBe(OPENING_PROBE_SCHEMA)
    expect(report.planId).toBe("parent-plan")
    expect(report.baselineSource).toBe("evidence-run")
    expect(report.candidates).toHaveLength(1)
    const candidate = report.candidates[0]!
    expect(candidate.section).toBe("chooseActive")
    expect(candidate.planId).toBe("candidate-arm-plan")
    expect(Array.isArray(candidate.entries)).toBe(true)
    expect(candidate.entriesSha256).toBe(openingEntriesSha256Of(candidate.entries))
    expect((candidate.entries as Record<string, unknown>[])[0]?.characterDefId).toBe(1209)
    // entries 只干预首发条目：无 tail 时只有一条
    expect((candidate.entries as unknown[]).length).toBe(1)
    // 落盘报告与返回值同源
    const onDisk = JSON.parse(readFileSync(join(outDir, "opening-probe.json"), "utf8")) as OpeningProbeReport
    expect(onDisk.candidates[0]?.entriesSha256).toBe(candidate.entriesSha256)
    // 没有 blocked 记录
    expect(existsSync(join(outDir, OPENING_PROBE_BLOCKED_FILE))).toBe(false)
    expect(DEFAULT_OPENING_PROBE_DEPS.relativePosixPath).toBeTypeOf("function")
  })

  it("无机械候选：落身份完整的 blocked 记录、不落报告，CLI exit 2（不伪装成失败/结论）", async () => {
    const root = mkdtempSync(join(tmpdir(), "rs-openprobe-none-"))
    const evidenceDir = join(root, "evidence")
    mkdirSync(evidenceDir, { recursive: true })
    const outDir = join(root, "probe")
    const deps = mockedDeps({ evidenceDir, seedBase: 901000, deckCharacters: [1305] })
    const args = mockedArgs({ runDir: evidenceDir, outDir, maxCandidates: 2 })
    await expect(runOpeningProbe(args, deps)).rejects.toBeInstanceOf(OpeningProbeNoCandidateError)
    expect(existsSync(join(outDir, "opening-probe.json"))).toBe(false)
    const blocked = JSON.parse(readFileSync(join(outDir, OPENING_PROBE_BLOCKED_FILE), "utf8")) as Record<string, unknown>
    expect(blocked).toMatchObject({
      schema: "opening-probe-blocked/1",
      version: OPENING_PROBE_SCHEMA,
      reason: "no-candidate",
      side: 0,
      planId: "parent-plan",
      seedBase: 901000,
      sections: ["chooseActive"],
      maxCandidates: 2,
    })
    expect(blocked.seeds).toEqual([901000, 901001])
    // CLI 契约：no-candidate = exit 2（0 = 报告已落；1 = 其它 fail-fast）
    const exitCode = await runOpeningProbeCli([
      "--run-dir", evidenceDir,
      "--out", join(root, "probe-cli"),
      "--sections", "chooseActive",
      "--games", "2",
      "--max-candidates", "2",
      "--reuse-baseline",
    ], deps)
    expect(exitCode).toBe(2)
  })
})
