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
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * flag-chains-section 测试（2026-09-15 第六轮 item ①）：合成 run 目录 →
 * `# Flag chains` 注入段逐行断言（链行字段 / zeroChainPlan 行 / 层前缀 / 降级行）。
 *
 * 合成形态与 batch-runner 的归档形态一致（`plan.side0.json` + `summary.json` +
 * `game-<NNNN>/plan_trace.json`；portfolio 加 `portfolio.side0.json` sidecar +
 * single 树的 manifest 引用），故这里同时是 loader（chain-stats-io 装载）与渲染器的
 * 端到端测试——不跑 CLI 子进程、零网络。
 */

import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import type { DecisionRuleV1, GamePlanV1 } from "../game-plan-v1.js"
import type { PlanTraceEntry, PlanTraceFile } from "../trace.js"
import { countFailedFlagChainGroups, countFlagChains, formatFlagChainsSection, loadFlagChainsGroups } from "./flag-chains-section.js"

const HEADER = "# Flag chains (mechanical; flag-chain identity for the current plan — writers set the flag, readers require it; conversion = reader hits / flagsSet; netContribution discounts inverse-read fallback traffic)"
const ZERO = "no flag chains in this plan (zeroChainPlan) — the tree has no sets/setsTurn writers or plan.flag/plan.turnFlag readers"

const TEMP_DIRS: string[] = []

afterAll(async () => {
  for (const d of TEMP_DIRS) await rm(d, { recursive: true, force: true })
})

function plan(over: Partial<GamePlanV1> = {}): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "flagchains001",
    parentPlanId: null,
    createdAt: "2026-09-15T00:00:00Z",
    author: "test",
    context: { deckCode: "ABC", opponent: { kind: "unknown_deck" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 7, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules: [],
    fallback: { policy: "conservative" },
    ...over,
  }
}

interface TraceEntrySpec {
  matched?: { scope: "global" | "phase" | "opening"; priority: number; layer?: "general" | "single"; layerLabel?: string }
  thenMiss?: string[]
  flagsSet?: string[]
}

function traceJson(planId: string, entries: readonly TraceEntrySpec[]): PlanTraceFile {
  const full: Array<Partial<PlanTraceEntry>> = entries.map((e, i) => ({
    seq: i + 1,
    round: 1,
    turn: 1,
    method: "action",
    stateLogIndex: null,
    phaseId: null,
    candidateCount: 1,
    matchedRule: e.matched === undefined
      ? null
      : {
        scope: e.matched.scope,
        priority: e.matched.priority,
        reason: "test",
        ...(e.matched.layer !== undefined ? { layer: e.matched.layer } : {}),
        ...(e.matched.layerLabel !== undefined ? { layerLabel: e.matched.layerLabel } : {}),
      },
    fallbackUsed: e.matched === undefined,
    chosen: null,
    notes: [],
    ...(e.thenMiss !== undefined ? { thenMiss: e.thenMiss } : {}),
    ...(e.flagsSet !== undefined ? { flagsSet: e.flagsSet } : {}),
  }))
  return { version: "PlanTraceV1", planId, side: 0, entries: full } as unknown as PlanTraceFile
}

interface SummarySpec {
  perRuleHits?: Record<string, number>
  perRuleThenMiss?: Record<string, number>
}

function summaryJson(over: SummarySpec = {}): Record<string, unknown> {
  return {
    planId: "flagchains001",
    games: 1,
    wins: 1,
    losses: 0,
    draws: 0,
    winRate: 1,
    avgRounds: 5,
    avgCoverage: 1,
    fallbackRate: 0,
    perGame: [],
    perRuleHits: over.perRuleHits ?? {},
    perRuleThenMiss: over.perRuleThenMiss ?? {},
    perRuleThenMissAvailability: {},
    perRuleThenMissPreviewFiltered: {},
  }
}

async function makeRunDir(files: Record<string, unknown>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "gi-flag-chains-"))
  TEMP_DIRS.push(dir)
  for (const [rel, content] of Object.entries(files)) {
    const path = join(dir, rel)
    await mkdir(join(path, ".."), { recursive: true })
    await writeFile(path, `${JSON.stringify(content, null, 2)}\n`, "utf-8")
  }
  return dir
}

/** 闭合链 + 正反读对：writer global:11 写 turn:fast_switch；读者 12（==true）/ 13（==false，同 then → INVERSE） */
function inversePairPlan(): GamePlanV1 {
  const sharedThen = { action_case: "playCard", card_def_id: 322008 } as const
  return plan({
    planId: "inversePair01",
    rules: [
      { priority: 11, when: [], then: { action_case: "useSkill", skill_type: "elemental_skill" }, setsTurn: ["fast_switch"], reason: "writer" },
      { priority: 12, when: [{ field: "plan.turnFlag.fast_switch", op: "==", value: true }], then: sharedThen, reason: "reader true" },
      { priority: 13, when: [{ field: "plan.turnFlag.fast_switch", op: "==", value: false }], then: sharedThen, reason: "reader false (fallback)" },
    ] as DecisionRuleV1[],
  })
}

/** 无链树：既无 sets/setsTurn 写侧，也无旗标读侧 */
function zeroChainPlan(): GamePlanV1 {
  return plan({
    planId: "zeroChain001",
    rules: [{ priority: 3, when: [{ field: "round", op: "<=", value: 2 }], then: { action_case: "declareEnd" }, reason: "no flags" }],
  })
}

describe("formatFlagChainsSection（合成 run 目录端到端）", () => {
  it("单组闭合链 + 正反读对：段首行 + 逐字段链行", async () => {
    const dir = await makeRunDir({
      "plan.side0.json": inversePairPlan(),
      "summary.json": summaryJson({
        perRuleHits: { "global:11": 1, "global:12": 1, "global:13": 1 },
        perRuleThenMiss: { "global:12": 1 },
      }),
      "game-0001/plan_trace.json": traceJson("inversePair01", [
        { matched: { scope: "global", priority: 11 }, flagsSet: ["turn:fast_switch"] },
        { matched: { scope: "global", priority: 12 } },
        { matched: { scope: "global", priority: 13 } },
        { thenMiss: ["global:12"] },
      ]),
    })
    const groups = await loadFlagChainsGroups([{ label: "mirror", dir }], 0)
    expect(countFlagChains(groups)).toBe(1)
    expect(countFailedFlagChainGroups(groups)).toBe(0)
    const text = formatFlagChainsSection(groups)
    const lines = text.split("\n")
    expect(lines[0]).toBe(HEADER)
    expect(lines[1]).toBe("")
    // 单组省略组头（多组才分节）
    expect(text).not.toContain("## Opponent group:")
    expect(lines[2]).toBe(
      "chain turn:fast_switch — writers [global:11 hits1/thenMiss0(av0,constraint0)]"
      + " → readers [global:12 hits1, global:13 hits1(INVERSE)]"
      + " — flagsSet 1 — conversion 2.00 — netContribution 0.667 — everEvaluated [12:true,13:true]",
    )
    // 段文本无中文（prompt 英文纪律）
    expect(text).not.toMatch(/[\u4e00-\u9fff]/)
  })

  it("零链树：只输出一行 zeroChainPlan 说明（无链行）", async () => {
    const dir = await makeRunDir({
      "plan.side0.json": zeroChainPlan(),
      "summary.json": summaryJson(),
      "game-0001/plan_trace.json": traceJson("zeroChain001", [{ matched: { scope: "global", priority: 3 } }]),
    })
    const groups = await loadFlagChainsGroups([{ label: "mirror", dir }], 0)
    expect(countFlagChains(groups)).toBe(0)
    const text = formatFlagChainsSection(groups)
    expect(text.split("\n").slice(0, 3)).toEqual([HEADER, "", ZERO])
    expect(text).not.toContain("chain turn:")
  })

  it("portfolio 一组：链带层前缀 + cross-layer 标注（跨层共享旗标）", async () => {
    const general = plan({
      planId: "portfolioGeneral1",
      rules: [{ priority: 5, when: [], then: { action_case: "useSkill", skill_type: "elemental_skill" }, setsTurn: ["prep"], reason: "general writer" }],
    })
    const single = plan({
      planId: "portfolioSingle1",
      rules: [{ priority: 9, when: [{ field: "plan.turnFlag.prep", op: "==", value: true }], then: { action_case: "playCard", card_def_id: 322008 }, reason: "single reader" }],
    })
    const dir = await makeRunDir({
      "plan.side0.json": general,
      "portfolio.side0.json": {
        version: "PlanPortfolioV1",
        portfolioId: "pf1",
        resolved: { generalId: general.planId, singles: { hongniu: { planId: single.planId } } },
        singles: [{ label: "hongniu", opponentDeckCode: "AAA", planRef: "plans/single.hongniu.r0.json" }],
        routing: "single:hongniu",
      },
      "plans/single.hongniu.r0.json": single,
      "summary.json": summaryJson({ perRuleHits: { "general:global:5": 1, "single:hongniu:global:9": 1 } }),
      "game-0001/plan_trace.json": traceJson("portfolioGeneral1", [
        { matched: { scope: "global", priority: 5, layer: "general" }, flagsSet: ["turn:prep"] },
        { matched: { scope: "global", priority: 9, layer: "single", layerLabel: "hongniu" } },
      ]),
    })
    const groups = await loadFlagChainsGroups([{ label: "hongniu", dir }], 0)
    const text = formatFlagChainsSection(groups)
    expect(text.split("\n")[2]).toBe(
      "chain turn:prep — writers [general:global:5 hits1/thenMiss0(av0,constraint0)]"
      + " → readers [single:hongniu:global:9 hits1]"
      + " — flagsSet 1 — conversion 1.00 — netContribution n/a — everEvaluated [9:true]"
      + " — layers [general, single:hongniu] — cross-layer",
    )
  })

  it("多组：逐组 `## Opponent group: <label>` 分节（单组省略组头）", async () => {
    const chainDir = await makeRunDir({
      "plan.side0.json": inversePairPlan(),
      "summary.json": summaryJson({ perRuleHits: { "global:11": 1 } }),
      "game-0001/plan_trace.json": traceJson("inversePair01", [{ matched: { scope: "global", priority: 11 }, flagsSet: ["turn:fast_switch"] }]),
    })
    const zeroDir = await makeRunDir({
      "plan.side0.json": zeroChainPlan(),
      "summary.json": summaryJson(),
      "game-0001/plan_trace.json": traceJson("zeroChain001", []),
    })
    const groups = await loadFlagChainsGroups([{ label: "mirror", dir: chainDir }, { label: "hongniu", dir: zeroDir }], 0)
    const text = formatFlagChainsSection(groups)
    const lines = text.split("\n")
    expect(lines[0]).toBe(HEADER)
    expect(lines[2]).toBe("## Opponent group: mirror")
    expect(lines[3]).toBe("")
    expect(lines[4].startsWith("chain turn:fast_switch — writers [global:11 ")).toBe(true)
    expect(lines).toContain("## Opponent group: hongniu")
    expect(lines).toContain(ZERO)
  })

  it("降级：无 plan.side0.json → 一行说明（其余组照常渲染）", async () => {
    const broken = await makeRunDir({ "summary.json": summaryJson() })
    const ok = await makeRunDir({
      "plan.side0.json": zeroChainPlan(),
      "summary.json": summaryJson(),
      "game-0001/plan_trace.json": traceJson("zeroChain001", []),
    })
    const groups = await loadFlagChainsGroups([{ label: "broken", dir: broken }, { label: "ok", dir: ok }], 0)
    expect(countFailedFlagChainGroups(groups)).toBe(1)
    const text = formatFlagChainsSection(groups)
    const degradeLine = text.split("\n").find((l) => l.startsWith("flag chains unavailable for this run directory — "))
    expect(degradeLine).toBeDefined()
    expect(degradeLine).toContain("plan.side0.json")
    expect(text).toContain(ZERO)
  })

  it("降级：portfolio sidecar 存在但 general 树不可得 → 一行说明（不抛错）", async () => {
    const dir = await makeRunDir({ "portfolio.side0.json": { version: "PlanPortfolioV1", singles: [] } })
    const groups = await loadFlagChainsGroups([{ label: "solo", dir }], 0)
    const text = formatFlagChainsSection(groups)
    expect(groups[0].report).toBeNull()
    expect(text.split("\n")[2].startsWith("flag chains unavailable for this run directory — ")).toBe(true)
    expect(text.split("\n")[2]).toContain("portfolio")
  })
})
