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
 * WP2 P0-3 replay-report 落盘单元测试：record 累计语义 + 写出文件 JSON 可解析、
 * 逐 op status 枚举合法（验收 §3-4 的离线替身——无需真 LLM 跑 reflect）。
 */

import { describe, expect, it } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import getData from "@gi-tcg/data"
import { CURRENT_VERSION } from "@gi-tcg/core"
import {
  bareFinalHasAccumulatedRevision,
  classifyFinalAdoption,
  createReplayReport,
  corpusDiagnosticsRecord,
  finalOpeningReplayDegradedLine,
  finalOpeningReplayOf,
  formatFinalOpeningReplayLine,
  hasOpeningReplayBasis,
  portfolioCorpusDiagnosticsRecord,
  recordFinalOpeningReplay,
  recordOverwriteCoverage,
  recordPatchReplay,
  recordResultClaims,
  writeReplayReport,
  type ReplayReport,
} from "./replay-report.js"
import { loadReplayCorpus, sideFileNames, type PatchAssertion, type ReplayCorpusDiagnostics } from "../plan-replay.js"
import { evaluateMeshClaim, type MeshClaimResultReading } from "../mesh-claims.js"
import type { GamePlanV1 } from "../game-plan-v1.js"

const STATUSES = ["fixed", "partial", "ineffective", "no-target"] as const

function assertionOf(status: PatchAssertion["status"], i: number): PatchAssertion {
  return {
    opIndex: i,
    op: "revise",
    ruleRef: `global:${10 + i}`,
    targetPoints: status === "no-target" ? 0 : 3,
    stillMatched: status === "ineffective" ? 3 : status === "partial" ? 1 : 0,
    nowFallback: status === "partial" ? 1 : 0,
    status,
    note: status === "ineffective" ? "静态回放无法确认 then 映射修复" : "",
  }
}

describe("replay-report（P0-3）", () => {
  it("recordPatchReplay 累计 patchIndex 与 totalAppliedOps；portfolioId 可选", () => {
    const report = createReplayReport("base00000001")
    expect(report.patches).toEqual([])
    expect(report.portfolioId).toBeUndefined()
    recordPatchReplay(report, { opsCount: 2, assertions: [assertionOf("fixed", 0)], fallbackRate: { base: 0.4, next: 0.2 } })
    recordPatchReplay(report, { opsCount: 1, assertions: [], fallbackRate: { base: 0.2, next: 0.2 } })
    expect(report.totalAppliedOps).toBe(3)
    expect(report.patches.map((p) => p.patchIndex)).toEqual([1, 2])
    const withPortfolio = createReplayReport("g0000000001", "pf0000000001")
    expect(withPortfolio.portfolioId).toBe("pf0000000001")
  })

  it("writeReplayReport 落盘 JSON 可解析、逐 op status 枚举合法、portfolio groups 保留", async () => {
    const dir = mkdtempSync(join(tmpdir(), "replay-report-"))
    try {
      const report = createReplayReport("base00000001", "pf0000000001")
      recordPatchReplay(report, {
        opsCount: 4,
        assertions: STATUSES.map((s, i) => assertionOf(s, i)),
        fallbackRate: { base: 0.5, next: 0.25 },
        groups: [
          { label: "hongniu", fallbackRate: { base: 0.5, next: 0.2 } },
          { label: "leihe", fallbackRate: { base: 0.5, next: 0.3 } },
        ],
      })
      const path = join(dir, "reflect.replay-report.r3.json")
      await writeReplayReport(path, report)
      const parsed = JSON.parse(await readFile(path, "utf-8")) as ReplayReport
      expect(parsed.basePlanId).toBe("base00000001")
      expect(parsed.portfolioId).toBe("pf0000000001")
      expect(parsed.totalAppliedOps).toBe(4)
      expect(parsed.patches).toHaveLength(1)
      expect(parsed.patches[0].patchIndex).toBe(1)
      expect(parsed.patches[0].opsCount).toBe(4)
      for (const a of parsed.patches[0].assertions) {
        expect(STATUSES).toContain(a.status)
      }
      expect(parsed.patches[0].groups?.[0]).toEqual({ label: "hongniu", fallbackRate: { base: 0.5, next: 0.2 } })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// ── M10（2026-09-21）：语料读取层缺口透传进 replay-report 的 JSON sidecar ──
//
// 文本侧已有 formatCorpusGapNote 一行；本键是给下游聚合脚本的机器可读版本。
// 契约：两侧/各组都无诊断 ⇒ 整键缺省（旧产物逐字节不变，读侧按 n/a）。
describe("M10：corpusDiagnostics 透传", () => {
  const gap = (missed: number): ReplayCorpusDiagnostics => ({
    backfillAttempted: 10,
    backfillRestored: 10 - missed,
    backfillMissed: missed,
    droppedNoSignature: missed > 0 ? 1 : 0,
    droppedUnparsable: 0,
  })

  it("两侧都无诊断 ⇒ undefined（整键缺省，不写空对象）", () => {
    expect(corpusDiagnosticsRecord(undefined, undefined)).toBeUndefined()
    expect(portfolioCorpusDiagnosticsRecord([{ label: "a" }, { label: "b" }])).toBeUndefined()
  })

  it("单树：只给存在的侧（base / next / 双侧）", () => {
    expect(corpusDiagnosticsRecord(gap(0), undefined)).toEqual({ base: gap(0) })
    expect(corpusDiagnosticsRecord(undefined, gap(2))).toEqual({ next: gap(2) })
    expect(corpusDiagnosticsRecord(gap(1), gap(3))).toEqual({ base: gap(1), next: gap(3) })
  })

  it("portfolio：只收有诊断的组（按组 label 归键）", () => {
    const r = portfolioCorpusDiagnosticsRecord([
      { label: "hongniu", base: gap(1), next: gap(2) },
      { label: "leihe" },
    ])
    expect(r).toEqual({ groups: { hongniu: { base: gap(1), next: gap(2) } } })
  })

  it("落盘：无缺口时键缺省；有缺口时 JSON 里可解析（round-trip 保真）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "replay-report-m10-"))
    try {
      const clean = createReplayReport("base00000001")
      recordPatchReplay(clean, {
        opsCount: 1,
        assertions: [],
        fallbackRate: { base: 0.1, next: 0.1 },
        corpusDiagnostics: corpusDiagnosticsRecord(undefined, undefined),
      })
      const cleanPath = join(dir, "clean.json")
      await writeReplayReport(cleanPath, clean)
      const cleanParsed = JSON.parse(await readFile(cleanPath, "utf-8")) as ReplayReport
      expect(cleanParsed.patches[0]).not.toHaveProperty("corpusDiagnostics")

      const gappy = createReplayReport("base00000001")
      recordPatchReplay(gappy, {
        opsCount: 1,
        assertions: [],
        fallbackRate: { base: 0.1, next: 0.1 },
        corpusDiagnostics: corpusDiagnosticsRecord(gap(2), gap(4)),
      })
      const gappyPath = join(dir, "gappy.json")
      await writeReplayReport(gappyPath, gappy)
      const gappyParsed = JSON.parse(await readFile(gappyPath, "utf-8")) as ReplayReport
      expect(gappyParsed.patches[0].corpusDiagnostics).toEqual({ base: gap(2), next: gap(4) })
      expect(gappyParsed.patches[0].corpusDiagnostics?.next?.backfillMissed).toBe(4)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// ── 路径 A：`opp.estimate.*` 恒假盲区的诊断键沿 corpusDiagnostics 通道透传 ──────────
//
// `ReplayCorpusDiagnostics.oppEstimateGatedRules` 由 `replayChainImpl` 按**被回放计划**
// 并入 `PlanReplayResult.corpusDiagnostics`（浅拷贝，无引用 ⇒ 键省略）。落盘路径不需要
// 任何新代码——`corpusDiagnosticsRecord` 原样带键即可（**纯增量键，schema 版本不动**）。
describe("路径 A：oppEstimateGatedRules 透传进 replay-report", () => {
  const gated = (refs: string[]): ReplayCorpusDiagnostics => ({
    backfillAttempted: 0,
    backfillRestored: 0,
    backfillMissed: 0,
    droppedNoSignature: 0,
    droppedUnparsable: 0,
    oppEstimateGatedRules: refs,
  })

  /** 无 estimate 引用的诊断（生产侧 `replayChainImpl` 对空集**不落键** ⇒ 键缺省） */
  const plain = (): ReplayCorpusDiagnostics => ({
    backfillAttempted: 0,
    backfillRestored: 0,
    backfillMissed: 0,
    droppedNoSignature: 0,
    droppedUnparsable: 0,
  })

  it("单树：base 有被闸规则、next 无 ⇒ 逐侧保留（键省略语义不互相污染）", () => {
    const r = corpusDiagnosticsRecord(gated(["global:3", "phase:early_game:7"]), undefined)
    expect(r?.base?.oppEstimateGatedRules).toEqual(["global:3", "phase:early_game:7"])
    expect(r?.next).toBeUndefined()
    // 无引用的侧：键缺省（旧形状逐字节不变）
    expect(corpusDiagnosticsRecord(plain(), undefined)?.base).not.toHaveProperty("oppEstimateGatedRules")
  })

  it("落盘：JSON 里可解析（round-trip 保真，且不改 schema 版本/顶层形状）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "replay-report-est-"))
    try {
      const report = createReplayReport("base00000001")
      recordPatchReplay(report, {
        opsCount: 1,
        assertions: [],
        fallbackRate: { base: 0.1, next: 0.1 },
        corpusDiagnostics: corpusDiagnosticsRecord(gated(["global:3", "opening:0"]), gated(["global:3", "global:4"])),
      })
      const path = join(dir, "estimate.json")
      await writeReplayReport(path, report)
      const parsed = JSON.parse(await readFile(path, "utf-8")) as ReplayReport
      expect(parsed.patches[0].corpusDiagnostics?.base?.oppEstimateGatedRules).toEqual(["global:3", "opening:0"])
      expect(parsed.patches[0].corpusDiagnostics?.next?.oppEstimateGatedRules).toEqual(["global:3", "global:4"])
      // 既有键原样（纯增量）
      expect(parsed.patches[0].corpusDiagnostics?.base?.backfillMissed).toBe(0)
      expect(parsed.totalAppliedOps).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("portfolio：逐组携带被闸规则键（与 groups 同键）", () => {
    const r = portfolioCorpusDiagnosticsRecord([
      { label: "hongniu", base: gated(["single:hongniu:global:3"]), next: plain() },
      { label: "leihe" },
    ])
    expect(r?.groups?.hongniu.base?.oppEstimateGatedRules).toEqual(["single:hongniu:global:3"])
    expect(r?.groups?.hongniu.next).not.toHaveProperty("oppEstimateGatedRules")
  })
})

// ── B3（2026-09-21）：overwritePatches 全量覆盖后的 `totalAppliedOps` 语义失真 ──
//
// 取证：iter 批 d0 r2 用 `overwritePatches: true` 的全量稿覆盖 13 条已合并 op，旧口径下
// `totalAppliedOps` 仍含被覆盖者 ⇒ 计数 ≠ 落盘树构成。修法 = 既有键**保留不动**（旧产物
// 兼容），另加增量键 `overwrittenAppliedOps` / `finalSource`；落盘树构成 =
// `totalAppliedOps - overwrittenAppliedOps`。
describe("B3：overwritePatches 覆盖账（增量键）", () => {
  it("recordOverwriteCoverage 累计被覆盖 op 数并落 finalSource；totalAppliedOps 不动", () => {
    const report = createReplayReport("base00000001")
    // 覆盖前：两条 patch 命令共 13 条 op（iter 批 d0 r2 的形状）
    recordPatchReplay(report, { opsCount: 8, assertions: [], fallbackRate: { base: 0.5, next: 0.4 } })
    recordPatchReplay(report, { opsCount: 5, assertions: [], fallbackRate: { base: 0.4, next: 0.3 } })
    expect(report.totalAppliedOps).toBe(13)
    expect(report.overwrittenAppliedOps).toBeUndefined()
    expect(report.finalSource).toBeUndefined()

    recordOverwriteCoverage(report, 13, "overwriteDraft")
    expect(report.totalAppliedOps).toBe(13) // 既有键保留不动
    expect(report.overwrittenAppliedOps).toBe(13)
    expect(report.finalSource).toBe("overwriteDraft")
    // 落盘树构成
    expect(report.totalAppliedOps - (report.overwrittenAppliedOps ?? 0)).toBe(0)

    // 覆盖后又合并 2 条 op：过程累计 15，落盘构成 2，来源回到 patches
    recordPatchReplay(report, { opsCount: 2, assertions: [], fallbackRate: { base: 0.3, next: 0.3 } })
    recordOverwriteCoverage(report, 0, "patches")
    expect(report.totalAppliedOps).toBe(15)
    expect(report.overwrittenAppliedOps).toBe(13)
    expect(report.finalSource).toBe("patches")

    // 再覆盖一次：覆盖量累加（13 + 2）
    recordOverwriteCoverage(report, 2, "overwriteDraft")
    expect(report.overwrittenAppliedOps).toBe(15)
    expect(report.finalSource).toBe("overwriteDraft")
  })

  it("落盘：未发生覆盖时两键缺省（旧产物形态逐字节不变）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "replay-report-b3-"))
    try {
      const report = createReplayReport("base00000001")
      recordPatchReplay(report, { opsCount: 3, assertions: [], fallbackRate: { base: 0.2, next: 0.1 } })
      const path = join(dir, "legacy.json")
      await writeReplayReport(path, report)
      const parsed = JSON.parse(await readFile(path, "utf-8")) as ReplayReport
      expect(parsed).not.toHaveProperty("overwrittenAppliedOps")
      expect(parsed).not.toHaveProperty("finalSource")
      expect(parsed.totalAppliedOps).toBe(3)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

// ── B4 勘误（2026-09-21）：裸 final 被误记成全量稿覆盖 ────────────────────────
//
// 取证：skillboost-ab-20260924 ctrl 臂 26/27 单元以**裸 final**（`{"action":"final"}`，不带
// revisedPlan / overwritePatches）收尾，落盘树仍带此前 patch#1/#3 的修订内容（反查 ctrl/r2/glm.d7
// 确认 patch 全部保留），而 harness 报 `finalSource="overwriteDraft"` 且
// `overwrittenAppliedOps === totalAppliedOps`（100% 覆盖）。
// 真实语义（`prompts/harness-patch-reflect.md` 协议文案）：裸 final = 以累计 patch 为产出
// ⇒ `"patches"` + 覆盖账 0（或省略）。判定单点 = `classifyFinalAdoption`；三分支见下。

/** 调用点（`run-plan-reflect.ts` 两处覆盖点）的等价记账：**只有显式全量稿**才记账 */
function applyFinalAdoption(report: ReplayReport, bareFinal: boolean, appliedOps: number): void {
  const adoption = classifyFinalAdoption(bareFinal, appliedOps)
  if (adoption.kind === "overwriteDraft") {
    recordOverwriteCoverage(report, adoption.coveredAppliedOps, "overwriteDraft")
    return
  }
  // 裸 final：来源沿用「最近一次塑造工作树的操作」（patch 合并处已记 "patches"），覆盖账 0
  recordOverwriteCoverage(report, 0, "patches")
}

describe("B4：裸 final / 显式全量稿 / 无修订三分支（finalSource 判定）", () => {
  it("分支 ①：裸 final + 有累计 patch ⇒ finalSource=\"patches\"、overwrittenAppliedOps=0（不记账）", () => {
    expect(classifyFinalAdoption(true, 13)).toEqual({ kind: "patches" })
    const report = createReplayReport("base00000001")
    recordPatchReplay(report, { opsCount: 8, assertions: [], fallbackRate: { base: 0.5, next: 0.4 } })
    recordPatchReplay(report, { opsCount: 5, assertions: [], fallbackRate: { base: 0.4, next: 0.3 } })
    applyFinalAdoption(report, true, report.totalAppliedOps)
    expect(report.finalSource).toBe("patches")
    // 旧口径在这里会写 13；新口径不落键（裸 final 没覆盖任何东西）
    expect(report.overwrittenAppliedOps).toBeUndefined()
    expect(report.totalAppliedOps).toBe(13)
    // 落盘树构成 = 全部累计 patch op（没有任何一条被覆盖）
    expect(report.totalAppliedOps - (report.overwrittenAppliedOps ?? 0)).toBe(13)
    const parsed = JSON.parse(JSON.stringify(report)) as ReplayReport
    expect(parsed.finalSource).toBe("patches")
    expect(parsed).not.toHaveProperty("overwrittenAppliedOps")
  })

  it("分支 ②：裸 final + 无任何累计修订 ⇒ 产物只可能是基线树（未修订）⇒ 拒收、两键缺省", () => {
    expect(bareFinalHasAccumulatedRevision({ appliedPatchOps: 0, patchVerdicts: 0, routeSwitchUnits: 0 })).toBe(false)
    // 调用方在此直接拒收（不合成全量稿），来源键无从落盘 ⇒ 与旧 sidecar 同形态（读侧 n/a）
    const report = createReplayReport("base00000001")
    expect(report.finalSource).toBeUndefined()
    expect(report.overwrittenAppliedOps).toBeUndefined()
    expect(report.totalAppliedOps).toBe(0)
    // 任一「塑造过工作树」的操作存在即非「未修订」（patch op / 换轴嫁接 / 全量稿接管后的 verdict）
    expect(bareFinalHasAccumulatedRevision({ appliedPatchOps: 13, patchVerdicts: 0, routeSwitchUnits: 0 })).toBe(true)
    expect(bareFinalHasAccumulatedRevision({ appliedPatchOps: 0, patchVerdicts: 0, routeSwitchUnits: 1 })).toBe(true)
    expect(bareFinalHasAccumulatedRevision({ appliedPatchOps: 0, patchVerdicts: 2, routeSwitchUnits: 0 })).toBe(true)
  })

  it("分支 ③：显式全量稿 ⇒ overwriteDraft + 被覆盖 op 数（既有读数逐字节不变）", () => {
    expect(classifyFinalAdoption(false, 13)).toEqual({ kind: "overwriteDraft", coveredAppliedOps: 13 })
    expect(classifyFinalAdoption(false, 0)).toEqual({ kind: "overwriteDraft", coveredAppliedOps: 0 })
    const report = createReplayReport("base00000001")
    recordPatchReplay(report, { opsCount: 13, assertions: [], fallbackRate: { base: 0.5, next: 0.4 } })
    applyFinalAdoption(report, false, report.totalAppliedOps)
    expect(report.finalSource).toBe("overwriteDraft")
    expect(report.overwrittenAppliedOps).toBe(13)
    expect(report.totalAppliedOps).toBe(13)
    expect(report.totalAppliedOps - (report.overwrittenAppliedOps ?? 0)).toBe(0)
    const parsed = JSON.parse(JSON.stringify(report)) as ReplayReport
    expect(parsed.finalSource).toBe("overwriteDraft")
    expect(parsed.overwrittenAppliedOps).toBe(13)
  })
})

// ── 收尾统一回放（2026-09-21）：`finalOpeningReplay` 增量键 ──────────────────
//
// 动机（iter4models 实测）：23/24 次 reflect 以 overwriteDraft 收尾 ⇒ `patches[].openingReplay`
// 只覆盖「基树 → 该条 patch 合并后」；全量 final 接管之后 opening 变化此前**没有任何机械
// 读数**（qf.d0 r2 的 revise_opening 机械生效后被同 run 全量 final 接管，只留 patch 期审计档）。
// 契约：收尾对「最终树 vs 基线树」跑**同一个** `openingReplayDiff`，落顶层
// `finalOpeningReplay`（同 schema + `finalSource` 回引）；两树相同 ⇒ `changed 0/N` 照常落档
// （可核验的 no-op ≠ 不可度量）；无 opening 语料 ⇒ 不落键、只打一行降级说明。

const gameData = getData(CURRENT_VERSION)

interface FinalReplayChar { id: number; definitionId: number; health: number; maxHealth: number; energy: number; maxEnergy: number; aura: number; defeated: boolean }

function finalReplayChar(definitionId: number, id: number): FinalReplayChar {
  return { id, definitionId, health: 10, maxHealth: 10, energy: 0, maxEnergy: 2, aura: 0, defeated: false }
}

/** 视角 state 最小构造（self = player[0]，三个存活角色 ⇒ chooseActive candidateCount 3） */
function finalReplayState(): unknown {
  const seat = (defIds: number[], activeId: number, hidden: boolean) => ({
    activeCharacterId: activeId,
    character: defIds.map((d, i) => finalReplayChar(d, -1 - i)),
    dice: [],
    handCard: hidden ? [{ id: -100, definitionId: 0 }] : [{ id: -100, definitionId: 330002 }],
    summon: [], support: [], combatStatus: [], declaredEnd: false, initiativeSkill: [], legendUsed: false, pileCard: [],
  })
  return {
    roundNumber: 0, currentTurn: 0, phase: 0,
    player: [seat([1305, 1209, 1111], -1, false), seat([2203, 1507, 1104], -10, true)],
  }
}

/** 单局 trace fixture：一条 chooseActive opening 决策点（`withOpening` = 内嵌签名，可度量） */
function writeFinalReplayFixture(runDir: string, withOpening: boolean): void {
  const { traceName } = sideFileNames(0)
  const gameDir = join(runDir, "game-0001")
  mkdirSync(gameDir, { recursive: true })
  const entry = {
    seq: 0, stateLogIndex: null, round: 0, turn: 0, method: "chooseActive",
    phaseId: null, candidateCount: 3, matchedRule: null, fallbackUsed: false, chosen: null, notes: [],
    ...(withOpening ? { stateSignature: JSON.stringify(finalReplayState()) } : { sigHash: "deadbeef00000000" }),
  }
  writeFileSync(join(gameDir, traceName), JSON.stringify({
    version: "PlanTraceV1", planId: "bbbbbbbbbbbb", parentPlanId: null, seed: 1,
    deckCodes: ["ABC", "ABC"], side: 0, opponentPolicy: "baseline", entries: [entry],
    summary: { result: "win", rounds: 5, decisionCounts: { total: 1, ruleMatched: 0, fallback: 0 }, coverage: 1, perMethod: {}, perRuleHits: {}, perRuleThenMiss: {} },
  }))
}

function finalReplayPlan(chooseActiveDefId: number): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "bbbbbbbbbbbb",
    parentPlanId: null,
    createdAt: "2026-09-21T00:00:00Z",
    author: "test",
    context: { deckCode: "ABC", opponent: { kind: "mirror" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 7, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [{ characterDefId: chooseActiveDefId, reason: "首发" }], mulligan: [], reroll: [] },
    phases: [],
    rules: [{ priority: 10, then: { action_case: "declareEnd" }, reason: "兜底" }],
    fallback: { policy: "conservative" },
  }
}

describe("收尾统一回放：finalOpeningReplay（2026-09-21）", () => {
  it("① overwriteDraft 且 opening 有差异 ⇒ changed>0 + 样例正确（落盘往返）", async () => {
    const runDir = mkdtempSync(join(tmpdir(), "replay-report-final-"))
    const outDir = mkdtempSync(join(tmpdir(), "replay-report-final-out-"))
    try {
      writeFinalReplayFixture(runDir, true)
      const corpus = await loadReplayCorpus(runDir, 0)
      const diff = finalOpeningReplayOf(
        [{ corpus, basePlan: finalReplayPlan(1305), nextPlan: finalReplayPlan(1209) }],
        gameData,
        "overwriteDraft",
      )
      expect(diff.finalSource).toBe("overwriteDraft")
      expect(diff.chooseActive).toEqual({ total: 1, measured: 1, changed: 1, dropped: 0 })
      expect(diff.samples).toEqual(["game-0001:seq0 chooseActive 1305 → 1209"])

      const report = createReplayReport("base00000001")
      recordOverwriteCoverage(report, 8, "overwriteDraft")
      recordFinalOpeningReplay(report, diff)
      const path = join(outDir, "final.json")
      await writeReplayReport(path, report)
      const parsed = JSON.parse(await readFile(path, "utf-8")) as ReplayReport
      expect(parsed.finalOpeningReplay?.finalSource).toBe("overwriteDraft")
      expect(parsed.finalOpeningReplay?.chooseActive.changed).toBe(1)
      expect(parsed.finalOpeningReplay?.samples).toEqual(["game-0001:seq0 chooseActive 1305 → 1209"])
      // 与 patches[].openingReplay **同 schema**（同键域，只多 finalSource）
      expect(Object.keys(parsed.finalOpeningReplay!).sort()).toEqual(["chooseActive", "finalSource", "mulligan", "reroll", "samples", "unmeasured"])
      // console 一行：中文前缀 + changed X/Y + 来源 + 样例
      const line = formatFinalOpeningReplayLine(diff)
      expect(line).toContain("opening 回放（最终树 vs 基线）：")
      expect(line).toContain("chooseActive changed 1/1")
      expect(line).toContain("来源=overwriteDraft")
      expect(line).toContain("1305 → 1209")
    } finally {
      rmSync(runDir, { recursive: true, force: true })
      rmSync(outDir, { recursive: true, force: true })
    }
  })

  it("② opening 无差异 ⇒ changed 0/N 照常落档（可核验的 no-op，不是「不可度量」）", async () => {
    const runDir = mkdtempSync(join(tmpdir(), "replay-report-final2-"))
    try {
      writeFinalReplayFixture(runDir, true)
      const corpus = await loadReplayCorpus(runDir, 0)
      const same = finalReplayPlan(1305)
      const diff = finalOpeningReplayOf([{ corpus, basePlan: same, nextPlan: same }], gameData, "patches")
      expect(diff.chooseActive).toEqual({ total: 1, measured: 1, changed: 0, dropped: 0 })
      expect(diff.samples).toEqual([])
      expect(hasOpeningReplayBasis(diff)).toBe(true)
      const line = formatFinalOpeningReplayLine(diff)
      expect(line).toContain("chooseActive changed 0/1")
      expect(line).toContain("no-op")
      // changed 0 的节不得被报成「不可度量」（mulligan/reroll 无语料点时的不可度量是各节自己的事）
      expect(line).not.toContain("chooseActive 不可度量")
      // 2026-10-27（路线级反思批）G：no-op 的语义禁令与读数同处出现——只指两棵树在已归档
      // 可求值点上选择相同；不是原路线健康证明、不覆盖未归档局面、不是强度或路线正确性证据、
      // 不得作为 route_audit 引用。
      expect(line).toContain("仅指两棵树在这些已归档且可求值的历史 opening 决策点上选择相同")
      expect(line).toContain("不是原路线健康证明")
      expect(line).toContain("不覆盖未归档局面")
      expect(line).toContain("不是强度或路线正确性证据")
      expect(line).toContain("不得作为 route_audit 引用")
      // changed > 0 时**不**落禁令句（禁令只属于 no-op 读法）
      const changedDiff = finalOpeningReplayOf(
        [{ corpus, basePlan: same, nextPlan: finalReplayPlan(1209) }],
        gameData,
        "patches",
      )
      const changedLine = formatFinalOpeningReplayLine(changedDiff)
      expect(changedLine).toContain("changed 1/1")
      expect(changedLine).not.toContain("不得作为 route_audit 引用")
    } finally {
      rmSync(runDir, { recursive: true, force: true })
    }
  })

  it("③ patches 收尾路径同样落键；lean 无签名 ⇒ 不可度量；无 opening 行 ⇒ 不落键 + 降级一行", async () => {
    const runDir = mkdtempSync(join(tmpdir(), "replay-report-final3-"))
    const leanDir = mkdtempSync(join(tmpdir(), "replay-report-final-lean-"))
    try {
      writeFinalReplayFixture(runDir, true)
      const corpus = await loadReplayCorpus(runDir, 0)
      const diff = finalOpeningReplayOf(
        [{ corpus, basePlan: finalReplayPlan(1305), nextPlan: finalReplayPlan(1209) }],
        gameData,
        "patches",
      )
      const report = createReplayReport("base00000001")
      recordFinalOpeningReplay(report, diff)
      expect(report.finalOpeningReplay?.finalSource).toBe("patches")
      expect(report.finalOpeningReplay?.chooseActive.changed).toBe(1)

      // lean 形态（有行、无签名）⇒ 仍有语料依据：落键并如实报「不可度量」
      writeFinalReplayFixture(leanDir, false)
      const lean = await loadReplayCorpus(leanDir, 0)
      const leanDiff = finalOpeningReplayOf(
        [{ corpus: lean, basePlan: finalReplayPlan(1305), nextPlan: finalReplayPlan(1209) }],
        gameData,
        "patches",
      )
      expect(hasOpeningReplayBasis(leanDiff)).toBe(true)
      const leanLine = formatFinalOpeningReplayLine(leanDiff)
      expect(leanLine).toContain("chooseActive 不可度量（0/0，剔除 1 行无签名）")
      expect(leanLine).not.toContain("no-op")
      const leanReport = createReplayReport("base00000001")
      recordFinalOpeningReplay(leanReport, leanDiff)
      expect(leanReport.finalOpeningReplay?.chooseActive.dropped).toBe(1)

      // 完全没有 opening 行（旧 run 目录）⇒ 无依据：不落键、一行文案为空、降级行有说明
      const none = finalOpeningReplayOf(
        [{ corpus: { side: 0, gameCount: 1, points: [], hasEval: false }, basePlan: finalReplayPlan(1305), nextPlan: finalReplayPlan(1209) }],
        gameData,
        "patches",
      )
      expect(hasOpeningReplayBasis(none)).toBe(false)
      expect(formatFinalOpeningReplayLine(none)).toBe("")
      expect(finalOpeningReplayDegradedLine("语料里没有 opening 决策点")).toContain("降级不度量")
      // 旧产物形态：新键缺省
      expect(createReplayReport("base00000001")).not.toHaveProperty("finalOpeningReplay")
    } finally {
      rmSync(runDir, { recursive: true, force: true })
      rmSync(leanDir, { recursive: true, force: true })
    }
  })
})

// ── L1-4 解决方案 2（2026-10-09）：结果指标 claim 的第二层求值（顶层 `resultClaims`）──
//
// 契约：① 无结果指标 claim ⇒ **整键缺省**（旧产物逐字节不变）；② 本键只收结果指标条目，
// `patches[].meshClaims` 保持**合并时**读数（恒 deferred，两层可对账）；③ 读数缺失 /
// 样本不足 ⇒ 条目仍 deferred（不落 hit/miss 假账）。
describe("L1-4-2：结果指标 claim 的第二层求值（resultClaims 增量键）", () => {
  const reading: MeshClaimResultReading = { source: "strength-gate", verdict: "supported", pairs: 40, winRatePp: 5, avgRounds: null }
  const claimOf = (c: string) => evaluateMeshClaim(c, [])

  it("无结果指标 claim ⇒ 不写键（旧产物逐字节不变）", () => {
    const report = createReplayReport("base00000001")
    recordPatchReplay(report, {
      opsCount: 1,
      assertions: [],
      fallbackRate: { base: 0.1, next: 0.1 },
      meshClaims: [claimOf("intent:A entries >= 1")],
    })
    expect(recordResultClaims(report, reading)).toBeNull()
    expect(report).not.toHaveProperty("resultClaims")
  })

  it("有结果指标 claim + 读数 ⇒ 回填 hit/miss；patches[].meshClaims 仍是合并时读数（deferred）", () => {
    const report = createReplayReport("base00000001")
    recordPatchReplay(report, {
      opsCount: 2,
      assertions: [],
      fallbackRate: { base: 0.4, next: 0.2 },
      meshClaims: [claimOf("intent:A entries >= 1"), claimOf("plan.winRate >= 3"), claimOf("plan.avgRounds <= -0.5")],
    })
    const settled = recordResultClaims(report, reading)
    expect(settled?.reading).toEqual(reading)
    // 只收结果指标条目（过程指标不重复落档）
    expect(settled?.claims.map((c) => [c.claim, c.status])).toEqual([
      ["plan.winRate >= 3", "hit"],
      ["plan.avgRounds <= -0.5", "deferred"],
    ])
    // 合并时读数原样保留（两层可对账）
    expect(report.patches[0].meshClaims?.map((c) => c.status)).toEqual(["no-target", "deferred", "deferred"])
    expect(report.resultClaims?.claims[0].granularity).toBe("result")
  })

  it("无读数（--strength-gate off）⇒ 键落档但条目全 deferred；落盘往返保真", async () => {
    const dir = mkdtempSync(join(tmpdir(), "replay-report-l14-"))
    try {
      const report = createReplayReport("base00000001")
      recordPatchReplay(report, {
        opsCount: 1,
        assertions: [],
        fallbackRate: { base: 0.3, next: 0.3 },
        meshClaims: [claimOf("plan.winRate >= 3")],
      })
      expect(recordResultClaims(report, null)?.reading).toBeNull()
      const path = join(dir, "off.json")
      await writeReplayReport(path, report)
      const parsed = JSON.parse(await readFile(path, "utf-8")) as ReplayReport
      expect(parsed.resultClaims?.reading).toBeNull()
      expect(parsed.resultClaims?.claims[0].status).toBe("deferred")
      expect(parsed.patches[0].meshClaims?.[0].status).toBe("deferred")
      // 旧键不动
      expect(parsed.totalAppliedOps).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
