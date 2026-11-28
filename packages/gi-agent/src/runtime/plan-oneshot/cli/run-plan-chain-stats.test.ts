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
 * plan:chain-stats 单测：合成 run 目录（1 条闭合链 + 1 个死链尾 + 1 组正反读对 +
 * diluted 读者 + orphan 读者，2 局 lean trace）钉住链净贡献口径——
 * conversion / netContribution / everEvaluated / diluted 标注、zeroChainPlan、
 * summary×trace 交叉核对、portfolio 报错、report.md 形态；
 * 另加 portfolio（两层组合）合成 run 目录：general 本层链 + single:A 写旗标 / general 读
 * 的跨层链 + single:B 无链 → 钉住 layers / crossLayer / zeroChainLayers / 分层计数归属。
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ActionSpecV1, DecisionRuleV1, GamePlanV1 } from "../game-plan-v1.js"
import type { PlanTraceEntry } from "../trace.js"
import {
  aggregateChainTraces,
  buildChainStatsPortfolioReport,
  buildChainStatsReport,
  collectFlagChains,
  renderChainStatsMarkdown,
} from "../chain-stats.js"
import { entryToChainCounts, loadChainStatsRun, traceFileNameOf, type ChainStatsPortfolioRunInput } from "./chain-stats-io.js"

const PLAN_ID = "chain-stats-fixture"

const THEN_SETUP: ActionSpecV1 = { action_case: "useSkill", skill_type: "elemental_skill" }
const THEN_PAYOFF: ActionSpecV1 = { action_case: "useSkill", skill_type: "burst" }
const THEN_DEAD: ActionSpecV1 = { action_case: "playCard", card_def_id: 332006 }
const THEN_ALT: ActionSpecV1 = { action_case: "switchActive", target: "opponent.active" }

function ruleOf(partial: Partial<DecisionRuleV1> & { priority: number }): DecisionRuleV1 {
  return { then: THEN_DEAD, reason: `r${partial.priority}`, ...partial }
}

/**
 * 旗标链 fixture：
 * - `turn:combo`：writer global:10（setsTurn），读者 global:20（== true 兑现）/
 *   global:21（== false 反读，then 与 global:20 逐字节相同）/ global:22（只在 anyOf 里读 → diluted）；
 * - `game:dead`：writer global:30（sets），无读者 → dead-end；
 * - `game:missing`：global:40 只读不写（且只在 anyOf 里读）→ orphan + diluted。
 */
function fixturePlan(planId: string = PLAN_ID): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId,
    parentPlanId: null,
    createdAt: "2026-09-15T00:00:00.000Z",
    author: "test",
    context: { deckCode: "fixture-deck", opponent: { kind: "unknown_deck" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 5, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [{ phaseId: "burst", when: [], rules: [] }],
    rules: [
      ruleOf({ priority: 10, when: [{ field: "dice.pyro", op: ">=", value: 2 }], then: THEN_SETUP, setsTurn: ["combo"] }),
      ruleOf({ priority: 20, when: [{ field: "plan.turnFlag.combo", op: "==", value: true }], then: THEN_PAYOFF }),
      ruleOf({ priority: 21, when: [{ field: "plan.turnFlag.combo", op: "==", value: false }], then: THEN_PAYOFF }),
      ruleOf({
        priority: 22,
        when: [{ anyOf: [{ field: "plan.turnFlag.combo", op: "==", value: true }, { field: "self.lastActionCase", op: "==", value: "useSkill" }] }],
        then: THEN_ALT,
      }),
      ruleOf({ priority: 30, then: THEN_DEAD, sets: ["dead"] }),
      ruleOf({
        priority: 40,
        when: [{ anyOf: [{ field: "plan.flag.missing", op: "==", value: true }, { field: "dice.pyro", op: ">=", value: 1 }] }],
        then: THEN_ALT,
      }),
    ],
    fallback: { policy: "declare_end" },
  }
}

/** 无链树（无任何 sets/setsTurn） */
function chainlessPlan(planId: string): GamePlanV1 {
  const plan = fixturePlan(planId)
  return {
    ...plan,
    rules: [
      ruleOf({ priority: 10, when: [{ field: "dice.pyro", op: ">=", value: 2 }], then: THEN_SETUP }),
      ruleOf({ priority: 20, when: [{ field: "self.active.hp", op: "<=", value: 3 }], then: THEN_ALT }),
    ],
  }
}

function entry(partial: Record<string, unknown>): Record<string, unknown> {
  return {
    seq: 0,
    round: 1,
    turn: 1,
    method: "action",
    stateLogIndex: null,
    phaseId: null,
    candidateCount: 0,
    matchedRule: null,
    fallbackUsed: false,
    chosen: null,
    notes: [],
    ...partial,
  }
}

function matched(priority: number): Record<string, unknown> {
  return { scope: "global", priority, reason: `r${priority}` }
}

/** 合成条目 → PlanTraceEntry（只填链统计读取的字段；lean 形态无 stateSignature） */
function asEntry(partial: Record<string, unknown>): PlanTraceEntry {
  return partial as unknown as PlanTraceEntry
}

/** 两局手工 trace（lean 形态：无 stateSignature，只有 sigHash 指针 + 计数字段） */
function fixtureTraces(planId: string = PLAN_ID): unknown[] {
  const meta = {
    version: "PlanTraceV1",
    planId,
    parentPlanId: null,
    deckCodes: null,
    side: 0,
    opponentPolicy: "plan",
    traceSignatures: "lean",
    sigHashAlgo: "sha256-16hex",
    summary: {},
  }
  const game0 = {
    ...meta,
    seed: 1,
    entries: [
      entry({ seq: 0, matchedRule: matched(10), flagsSet: ["turn:combo"], sigHash: "aaa" }),
      entry({ seq: 1, matchedRule: matched(10), flagsSet: ["turn:combo"], sigHash: "bbb" }),
      entry({ seq: 2, matchedRule: matched(20), sigHash: "ccc" }),
      entry({ seq: 3, matchedRule: matched(21), sigHash: "ddd" }),
      entry({ seq: 4, fallbackUsed: true, fallbackPolicy: "declare_end", sigHash: "eee" }),
      entry({ seq: 5, thenMiss: ["global:40"], thenMissAvailability: ["global:40"], sigHash: "fff" }),
      entry({ seq: 6, thenMiss: ["global:10"], thenMissAvailability: ["global:10"], sigHash: "ggg" }),
    ],
  }
  const game1 = {
    ...meta,
    seed: 2,
    entries: [
      entry({ seq: 0, matchedRule: matched(10), flagsSet: ["turn:combo"], sigHash: "hhh" }),
      entry({ seq: 1, matchedRule: matched(20), sigHash: "iii" }),
      entry({ seq: 2, matchedRule: matched(20), sigHash: "jjj" }),
      entry({ seq: 3, matchedRule: matched(30), flagsSet: ["game:dead"], sigHash: "kkk" }),
      entry({ seq: 4, thenMiss: ["global:10"], thenMissAvailability: ["global:10"], sigHash: "lll" }),
      entry({ seq: 5, thenMiss: ["global:40"], thenMissAvailability: ["global:40"], thenMissPreviewFiltered: ["global:40"], sigHash: "mmm" }),
      entry({ seq: 6, thenMiss: ["global:40"], sigHash: "nnn" }),
      entry({ seq: 7, thenMiss: ["global:30"], sigHash: "ooo" }),
    ],
  }
  return [game0, game1]
}

/** 与 fixtureTraces 逐键一致的 summary 聚合（交叉核对应 0 处不一致） */
function fixtureSummary(): Record<string, unknown> {
  return {
    planId: PLAN_ID,
    games: 2,
    perRuleHits: { "global:10": 3, "global:20": 3, "global:21": 1, "global:30": 1 },
    perRuleThenMiss: { "global:10": 2, "global:30": 1, "global:40": 3 },
    perRuleThenMissAvailability: { "global:10": 2, "global:40": 2 },
    perRuleThenMissPreviewFiltered: { "global:40": 1 },
  }
}

async function writeRun(root: string, plan: GamePlanV1, traces: unknown[], summary: unknown | null): Promise<string> {
  const runDir = join(root, plan.planId)
  await mkdir(runDir, { recursive: true })
  await writeFile(join(runDir, "plan.side0.json"), `${JSON.stringify(plan, null, 2)}\n`, "utf-8")
  if (summary !== null) await writeFile(join(runDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf-8")
  for (let i = 0; i < traces.length; i++) {
    const dir = join(runDir, `game-${String(i + 1).padStart(4, "0")}`)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, traceFileNameOf(0)), `${JSON.stringify(traces[i], null, 2)}\n`, "utf-8")
  }
  return runDir
}

async function loadReport(runDir: string) {
  const input = await loadChainStatsRun(runDir, 0)
  return {
    input,
    report: buildChainStatsReport({
      runDir: input.runDir,
      side: input.side,
      plan: input.plan,
      traces: input.gameTraces.map((g) => g.entries),
      games: input.gameTraces.length,
      summary: input.summary,
      warnings: input.warnings,
    }),
  }
}

describe("plan:chain-stats（run 目录 + 旗标链净贡献）", () => {
  let tmp: string
  let chainRun: string

  beforeAll(async () => {
    tmp = await mkdtemp(join(tmpdir(), "chain-stats-"))
    chainRun = await writeRun(tmp, fixturePlan(), fixtureTraces(), fixtureSummary())
  })

  afterAll(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  it("静态模型：只有 writer 的旗标成链，dead-end / orphan / diluted 判据", () => {
    const model = collectFlagChains(fixturePlan())
    expect(model.chains.map((c) => c.flag)).toEqual(["game:dead", "turn:combo"])
    expect(model.deadEndFlags).toEqual(["game:dead"])
    expect(model.orphanReadFlags).toEqual(["game:missing"])
    expect(model.orphanReaderRefs).toEqual(["global:40"])
    // global:22（只 anyOf 读 turn:combo）与 global:40（只 anyOf 读 game:missing）都 diluted
    expect(model.dilutedReaderRefs).toEqual(["global:22", "global:40"])
  })

  it("闭合链：flagsSet / conversion / netContribution / everEvaluated / diluted", async () => {
    const { report, input } = await loadReport(chainRun)
    expect(input.gameTraces).toHaveLength(2)
    expect(report.games).toBe(2)
    expect(report.side).toBe(0)
    expect(report.planId).toBe(PLAN_ID)
    expect(report.zeroChainPlan).toBe(false)
    expect(report.chains.map((c) => c.flag)).toEqual(["game:dead", "turn:combo"])

    const combo = report.chains.find((c) => c.flag === "turn:combo")!
    expect(combo.scope).toBe("turn")
    // writer global:10：hits 3；thenMiss 2（availability 2）→ constraint 0
    expect(combo.writers).toHaveLength(1)
    expect(combo.writers[0]).toMatchObject({
      ruleRef: "global:10",
      priority: 10,
      hits: 3,
      thenMiss: 2,
      avail: 2,
      previewFiltered: 0,
      constraint: 0,
      then: THEN_SETUP,
    })
    // 读者三行：global:20（兑现 3）/ global:21（反读 1）/ global:22（diluted，未求值）
    expect(combo.readers.map((r) => r.ruleRef)).toEqual(["global:20", "global:21", "global:22"])
    expect(combo.readers[0]).toMatchObject({ hits: 3, thenMiss: 0, constraint: 0, everEvaluated: true, diluted: false })
    expect(combo.readers[1]).toMatchObject({ hits: 1, thenMiss: 0, everEvaluated: true, diluted: false })
    expect(combo.readers[2]).toMatchObject({ hits: 0, thenMiss: 0, everEvaluated: false, diluted: true })
    // flagsSet = 3（两局共 3 次置位）；conversion = 读者总命中 4 / 3
    expect(combo.flagsSet).toBe(3)
    expect(combo.conversion).toBeCloseTo(4 / 3, 10)
    // 正反读对：global:20（== true）与 global:21（== false）then 逐字节相同
    expect(combo.inversePairs).toEqual([
      { ruleRefTrue: "global:20", ruleRefFalse: "global:21", hitsTrue: 3, hitsFalse: 1 },
    ])
    // netContribution = 4 / (4 + 1)
    expect(combo.netContribution).toBeCloseTo(0.8, 10)

    const dead = report.chains.find((c) => c.flag === "game:dead")!
    expect(dead.writers[0]).toMatchObject({ ruleRef: "global:30", hits: 1, thenMiss: 1, constraint: 1 })
    expect(dead.readers).toEqual([])
    expect(dead.flagsSet).toBe(1)
    expect(dead.conversion).toBe(0)
    expect(dead.netContribution).toBeNull()

    expect(report.totals).toEqual({
      flagsSet: 4,
      chainRules: 5, // global:10/20/21/22/30（orphan 的 global:40 不在任何链内）
      deadEndFlags: 1,
      orphanReads: 1,
      dilutedReaders: 2,
      inversePairs: 1,
    })
    expect(report.deadEndFlagList).toEqual(["game:dead"])
    expect(report.orphanReaderRefList).toEqual(["global:40"])
    expect(report.dilutedReaderRefList).toEqual(["global:22", "global:40"])
  })

  it("计数来源：summary 权威 + 逐局 trace 交叉核对", async () => {
    const { report } = await loadReport(chainRun)
    expect(report.counting.summaryPresent).toBe(true)
    expect(report.counting.fieldSource).toEqual({
      hits: "summary",
      thenMiss: "summary",
      availability: "summary",
      previewFiltered: "summary",
    })
    expect(report.counting.flagsSetSource).toBe("trace")
    expect(report.counting.mismatches).toEqual([])
    expect(report.counting.entries).toBe(15)
    // 两条静态告警（dead-end / orphan），无 summary 相关告警
    expect(report.warnings).toHaveLength(2)
    expect(report.warnings[0]).toContain("写了无读")
    expect(report.warnings[1]).toContain("读了无写")
  })

  it("summary 与 trace 不一致 → 逐键进 mismatches（取值仍以 summary 为准）", async () => {
    const plan = fixturePlan("chain-stats-mismatch")
    const runDir = await writeRun(tmp, plan, fixtureTraces(plan.planId), {
      ...fixtureSummary(),
      planId: plan.planId,
      perRuleHits: { "global:10": 3, "global:20": 5, "global:21": 1, "global:30": 1 },
    })
    const { report, input } = await loadReport(runDir)
    expect(input.warnings).toEqual([])
    expect(report.counting.mismatches).toEqual([
      { ruleRef: "global:20", field: "hits", summary: 5, trace: 3 },
    ])
    const combo = report.chains.find((c) => c.flag === "turn:combo")!
    expect(combo.readers[0].hits).toBe(5)
    expect(combo.netContribution).toBeCloseTo(6 / 7, 10)
  })

  it("缺 summary.json → 全部回落逐局 trace + warning", async () => {
    const plan = fixturePlan("chain-stats-nosummary")
    const runDir = await writeRun(tmp, plan, fixtureTraces(plan.planId), null)
    const { report, input } = await loadReport(runDir)
    expect(report.counting.summaryPresent).toBe(false)
    expect(report.counting.fieldSource).toEqual({
      hits: "trace",
      thenMiss: "trace",
      availability: "trace",
      previewFiltered: "trace",
    })
    expect(report.counting.mismatches).toEqual([])
    expect(input.warnings.some((w) => w.includes("summary"))).toBe(true)
    const combo = report.chains.find((c) => c.flag === "turn:combo")!
    expect(combo.readers[0].hits).toBe(3)
  })

  it("trace planId 与归档计划不一致 → warning（不阻断）", async () => {
    const plan = fixturePlan("chain-stats-idmismatch")
    const runDir = await writeRun(tmp, plan, fixtureTraces(), null)
    const { input } = await loadReport(runDir)
    expect(input.warnings.some((w) => w.includes("planId"))).toBe(true)
  })

  it("无链树 → zeroChainPlan=true（0链计数+1）", async () => {
    const plan = chainlessPlan("chain-stats-zero")
    const runDir = await writeRun(tmp, plan, fixtureTraces(plan.planId), null)
    const { report } = await loadReport(runDir)
    expect(report.chains).toEqual([])
    expect(report.zeroChainPlan).toBe(true)
    expect(report.totals).toEqual({
      flagsSet: 0,
      chainRules: 0,
      deadEndFlags: 0,
      orphanReads: 0,
      dilutedReaders: 0,
      inversePairs: 0,
    })
    const md = renderChainStatsMarkdown(report)
    expect(md).toContain("zeroChainPlan=true")
    expect(md).toContain("该树无旗标链（0链计数+1）")
  })

  it("report.md：每链一张小表 + totals 行 + 正反读对表", async () => {
    const { report } = await loadReport(chainRun)
    const md = renderChainStatsMarkdown(report)
    expect(md).toContain("| chains | flagsSet | chainRules | deadEndFlags | orphanReads | dilutedReaders | inversePairs |")
    expect(md).toContain("| 2 | 4 | 5 | 1 | 1 | 2 | 1 |")
    expect(md).toContain("### `turn:combo`（scope=turn）")
    expect(md).toContain("### `game:dead`（scope=game）")
    expect(md).toContain("| ruleRefTrue | ruleRefFalse | hitsTrue | hitsFalse |")
    expect(md).toContain("| global:20 | global:21 | 3 | 1 |")
    expect(md).toContain("| reader | global:22 | 22 | 0 | 0 | — | — | 0 | yes | no | — |")
  })

  it("portfolio 产物 → 明确报错（组合树留扩展点）", async () => {
    const runDir = join(tmp, "chain-stats-portfolio")
    await mkdir(runDir, { recursive: true })
    await writeFile(join(runDir, "portfolio.side0.json"), "{}\n", "utf-8")
    await expect(loadChainStatsRun(runDir, 0)).rejects.toThrow(/portfolio/)
  })

  it("缺 plan.side0.json → 明确报错", async () => {
    const runDir = join(tmp, "chain-stats-noplan")
    await mkdir(runDir, { recursive: true })
    await expect(loadChainStatsRun(runDir, 0)).rejects.toThrow(/plan\.side0\.json/)
  })
})

describe("chain-stats 判据细节", () => {
  it("diluted 只看序列字段：top-level 序列引用使规则不 diluted", () => {
    const plan = fixturePlan("chain-stats-diluted")
    plan.rules = [
      ...plan.rules,
      // 50：top-level 旗标读 + anyOf 技能史 → 不 diluted（证明 skillUsedThisTurn 计入序列字段）
      ruleOf({
        priority: 50,
        when: [
          { field: "plan.turnFlag.combo", op: "==", value: true },
          { anyOf: [{ field: "self.skillUsedThisTurn.burst", op: "==", value: true }] },
        ],
        then: THEN_ALT,
      }),
      // 51：top-level 出牌史 + anyOf 旗标读 → 不 diluted（证明 cardPlayedThisTurn 计入）
      ruleOf({
        priority: 51,
        when: [
          { field: "self.cardPlayedThisTurn.332006", op: "==", value: true },
          { anyOf: [{ field: "plan.flag.other", op: "==", value: true }] },
        ],
        then: THEN_ALT,
      }),
      // 52：top-level 动作史 + anyOf 旗标读 → 不 diluted（证明 lastActionCase 计入）
      ruleOf({
        priority: 52,
        when: [
          { field: "self.lastActionCase", op: "==", value: "useSkill" },
          { anyOf: [{ field: "plan.flag.other", op: "==", value: true }] },
        ],
        then: THEN_ALT,
      }),
      // 53：全部序列引用都在 anyOf 里 → diluted
      ruleOf({
        priority: 53,
        when: [{ anyOf: [{ field: "plan.flag.other", op: "==", value: true }, { field: "self.skillUsedThisTurn.burst", op: "==", value: true }] }],
        then: THEN_ALT,
      }),
    ]
    const model = collectFlagChains(plan)
    expect(model.dilutedReaderRefs).toEqual(["global:22", "global:40", "global:53"])
  })

  it("orphanReads 按旗标名计数（同旗标两个读者仍算 1）", () => {
    const plan = fixturePlan("chain-stats-orphan")
    plan.rules = [
      ruleOf({ priority: 10, then: THEN_SETUP, setsTurn: ["combo"] }),
      ruleOf({ priority: 20, when: [{ field: "plan.flag.ghost", op: "==", value: true }], then: THEN_PAYOFF }),
      ruleOf({ priority: 21, when: [{ field: "plan.flag.ghost", op: "==", value: false }], then: THEN_PAYOFF }),
    ]
    const model = collectFlagChains(plan)
    expect(model.orphanReadFlags).toEqual(["game:ghost"])
    expect(model.orphanReaderRefs).toEqual(["global:20", "global:21"])
    const report = buildChainStatsReport({ runDir: "x", side: 0, plan, traces: [], summary: null })
    expect(report.totals.orphanReads).toBe(1)
    // ghost 无 writer → 不成链：唯一链是 turn:combo（写而无读）
    expect(report.chains.map((c) => c.flag)).toEqual(["turn:combo"])
    expect(report.totals.deadEndFlags).toBe(1)
  })

  it("读极性只认 == 的布尔字面量（!= 与非布尔值不算正反读对）", () => {
    const plan = fixturePlan("chain-stats-polarity")
    plan.rules = [
      ruleOf({ priority: 10, then: THEN_SETUP, setsTurn: ["combo"] }),
      ruleOf({ priority: 20, when: [{ field: "plan.turnFlag.combo", op: "!=", value: false }], then: THEN_PAYOFF }),
      ruleOf({ priority: 21, when: [{ field: "plan.turnFlag.combo", op: "==", value: false }], then: THEN_PAYOFF }),
      ruleOf({ priority: 22, when: [{ field: "plan.turnFlag.combo", op: "==", value: "true" }], then: THEN_PAYOFF }),
    ]
    const model = collectFlagChains(plan)
    const combo = model.chains.find((c) => c.flag === "turn:combo")!
    expect(combo.readers.map((r) => [r.ruleRef, r.polarity])).toEqual([
      ["global:20", null],
      ["global:21", "negative"],
      ["global:22", "positive"],
    ])
    const report = buildChainStatsReport({ runDir: "x", side: 0, plan, traces: [], summary: null })
    expect(report.chains[0].inversePairs).toEqual([
      { ruleRefTrue: "global:22", ruleRefFalse: "global:21", hitsTrue: 0, hitsFalse: 0 },
    ])
  })

  it("动态 $ 引用极性未知 → 不参与正反读对", () => {
    const plan = fixturePlan("chain-stats-dynamic")
    plan.rules = [
      ruleOf({ priority: 10, then: THEN_SETUP, setsTurn: ["combo"] }),
      // value = $plan.turnFlag.combo（动态引用）：算读者但极性未知，故无正反读对
      ruleOf({ priority: 20, when: [{ field: "self.active.hp", op: "<=", value: "$plan.turnFlag.combo" }], then: THEN_PAYOFF }),
    ]
    const model = collectFlagChains(plan)
    const combo = model.chains.find((c) => c.flag === "turn:combo")!
    expect(combo.readers).toHaveLength(1)
    expect(combo.readers[0].polarity).toBeNull()
    const report = buildChainStatsReport({ runDir: "x", side: 0, plan, traces: [], summary: null })
    expect(report.chains[0].inversePairs).toEqual([])
    expect(report.chains[0].netContribution).toBeNull()
  })

  it("phase 规则键带 phaseId；同 then 的正反读对跨 scope 也能配对", () => {
    const plan = fixturePlan("chain-stats-phase")
    plan.phases = [{
      phaseId: "burst",
      when: [],
      rules: [
        ruleOf({ priority: 5, when: [{ field: "plan.flag.ready", op: "==", value: true }], then: THEN_PAYOFF, sets: ["ready"] }),
        ruleOf({ priority: 6, when: [{ field: "plan.flag.ready", op: "==", value: false }], then: THEN_PAYOFF }),
      ],
    }]
    plan.rules = []
    const report = buildChainStatsReport({ runDir: "x", side: 0, plan, traces: [], summary: null })
    const chain = report.chains.find((c) => c.flag === "game:ready")!
    expect(chain.writers[0].ruleRef).toBe("phase:burst:5")
    expect(chain.readers.map((r) => r.ruleRef)).toEqual(["phase:burst:5", "phase:burst:6"])
    // writer 自己也读同名旗标（自读）→ 与 phase:burst:6 构成正反读对
    expect(chain.inversePairs).toEqual([
      { ruleRefTrue: "phase:burst:5", ruleRefFalse: "phase:burst:6", hitsTrue: 0, hitsFalse: 0 },
    ])
  })
})

describe("chain-stats 计数视图映射", () => {
  it("trace 条目 → ChainTraceEntry：归因键含 phaseId、子集字段缺省补空、lean 无签名", () => {
    const phase = entryToChainCounts(asEntry(entry({ seq: 0, phaseId: "burst", matchedRule: { scope: "phase", priority: 20, reason: "r" } })))
    expect(phase.matchedRuleKey).toBe("phase:burst:20")
    expect(phase.thenMiss).toEqual([])
    expect(phase.thenMissAvailability).toEqual([])
    expect(phase.flagsSet).toEqual([])
    const global = entryToChainCounts(asEntry(entry({
      seq: 1,
      matchedRule: matched(10),
      thenMiss: ["global:40"],
      thenMissPreviewFiltered: ["global:40"],
      flagsSet: ["turn:combo"],
      sigHash: "zzz",
    })))
    expect(global.matchedRuleKey).toBe("global:10")
    expect(global.thenMiss).toEqual(["global:40"])
    expect(global.thenMissPreviewFiltered).toEqual(["global:40"])
    expect(global.flagsSet).toEqual(["turn:combo"])
  })

  it("P1-5：thenMissDisabled 透传（缺键不落键 = 旧形状），聚合侧 disabled 子读在位", () => {
    const withDisabled = entryToChainCounts(asEntry(entry({
      seq: 0,
      thenMiss: ["global:9"],
      thenMissAvailability: ["global:9"],
      thenMissDisabled: ["global:9"],
    })))
    expect(withDisabled.thenMissDisabled).toEqual(["global:9"])
    // 旧产物（条目无该键）：不落键（形状逐字节不变）⇒ 聚合按 0
    const legacy = entryToChainCounts(asEntry(entry({ seq: 1, thenMiss: ["global:9"], thenMissAvailability: ["global:9"] })))
    expect("thenMissDisabled" in legacy).toBe(false)
    const agg = aggregateChainTraces([[withDisabled, legacy]])
    expect(agg.perRule.get("global:9")).toMatchObject({ thenMiss: 2, availability: 2, disabled: 1 })
  })

  it("组合模式归因键带层前缀（general: / single:<label>:）", () => {
    const general = entryToChainCounts(asEntry(entry({
      seq: 0,
      matchedRule: { scope: "global", priority: 7, reason: "r", layer: "general" },
    })))
    expect(general.matchedRuleKey).toBe("general:global:7")
    const single = entryToChainCounts(asEntry(entry({
      seq: 1,
      phaseId: "burst",
      matchedRule: { scope: "phase", priority: 5, reason: "r", layer: "single", layerLabel: "A" },
    })))
    expect(single.matchedRuleKey).toBe("single:A:phase:burst:5")
  })
})

// ── portfolio（两层组合）─────────────────────────────────────────────────

/**
 * 组合 fixture：
 * - general：`turn:local` 本层闭合链（global:10 写、global:11 读）+ global:7 读 single:A 写的 `game:shared`；
 * - single A：global:5 写 `game:shared`（跨层）+ global:6 写 `game:onlyA`（组合层也是死链尾）；
 * - single B：无 `sets`/`setsTurn`（该层 0 链 → zeroChainLayers 计数）。
 * routing = single:A（B 不参与执行，故 trace 无 B 层键）。
 */
const PF_GENERAL_ID = "pf-general"
const PF_SINGLE_A_ID = "pf-single-a"
const PF_SINGLE_B_ID = "pf-single-b"

function layeredRule(partial: Partial<DecisionRuleV1> & { priority: number }): DecisionRuleV1 {
  return ruleOf(partial)
}

function pfGeneralPlan(): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: PF_GENERAL_ID,
    parentPlanId: null,
    createdAt: "2026-09-15T00:00:00.000Z",
    author: "test",
    context: { deckCode: "pf-general-deck", opponent: { kind: "unknown_deck" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 5, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules: [
      // 跨层读：旗标由 single:A 层置位
      layeredRule({ priority: 7, when: [{ field: "plan.flag.shared", op: "==", value: true }], then: THEN_PAYOFF }),
      // 本层链：写 + 读都在 general
      layeredRule({ priority: 10, when: [{ field: "dice.pyro", op: ">=", value: 2 }], then: THEN_SETUP, setsTurn: ["local"] }),
      layeredRule({ priority: 11, when: [{ field: "plan.turnFlag.local", op: "==", value: true }], then: THEN_PAYOFF }),
    ],
    fallback: { policy: "declare_end" },
  }
}

function pfSingleAPlan(): GamePlanV1 {
  const plan = pfGeneralPlan()
  return {
    ...plan,
    planId: PF_SINGLE_A_ID,
    context: { deckCode: "pf-single-a-deck", opponent: { kind: "known_deck", deckCode: "deckA" } },
    rules: [
      // 跨层写：general 层读 game:shared
      layeredRule({ priority: 5, when: [{ field: "self.active.hp", op: "<=", value: 8 }], then: THEN_SETUP, sets: ["shared"] }),
      // 组合层也是写而无读（dead-end）
      layeredRule({ priority: 6, then: THEN_DEAD, sets: ["onlyA"] }),
    ],
  }
}

function pfSingleBPlan(): GamePlanV1 {
  const plan = pfGeneralPlan()
  return {
    ...plan,
    planId: PF_SINGLE_B_ID,
    context: { deckCode: "pf-single-b-deck", opponent: { kind: "known_deck", deckCode: "deckB" } },
    rules: [
      layeredRule({ priority: 5, when: [{ field: "self.active.hp", op: "<=", value: 3 }], then: THEN_ALT }),
    ],
  }
}

/** 逐层归因键（trace matchedRule 的层标注形态） */
function matchedLayered(priority: number, layer: "general" | "single", layerLabel?: string): Record<string, unknown> {
  return {
    scope: "global",
    priority,
    reason: `r${priority}`,
    layer,
    ...(layerLabel !== undefined ? { layerLabel } : {}),
  }
}

/** 两局 lean trace：single:A 置 game:shared ×2、general 置 turn:local ×3 */
function pfTraces(): unknown[] {
  const meta = (seed: number) => ({
    version: "PlanTraceV1",
    planId: PF_GENERAL_ID,
    parentPlanId: null,
    deckCodes: ["pf-general-deck", "deckA"],
    side: 0,
    opponentPolicy: "plan:pf-single-a",
    routing: "single:A",
    portfolioId: "pf0portfolio0",
    traceSignatures: "lean",
    sigHashAlgo: "sha256-16hex",
    seed,
    summary: {},
  })
  const game0 = {
    ...meta(1),
    entries: [
      entry({ seq: 0, matchedRule: matchedLayered(5, "single", "A"), flagsSet: ["game:shared"], sigHash: "a1" }),
      entry({ seq: 1, matchedRule: matchedLayered(7, "general"), sigHash: "a2" }),
      entry({ seq: 2, matchedRule: matchedLayered(10, "general"), flagsSet: ["turn:local"], sigHash: "a3" }),
      entry({ seq: 3, matchedRule: matchedLayered(11, "general"), sigHash: "a4" }),
      entry({ seq: 4, matchedRule: matchedLayered(10, "general"), flagsSet: ["turn:local"], sigHash: "a5" }),
      entry({ seq: 5, fallbackUsed: true, fallbackPolicy: "declare_end", sigHash: "a6" }),
    ],
  }
  const game1 = {
    ...meta(2),
    entries: [
      entry({ seq: 0, matchedRule: matchedLayered(5, "single", "A"), flagsSet: ["game:shared"], sigHash: "b1" }),
      entry({ seq: 1, matchedRule: matchedLayered(7, "general"), sigHash: "b2" }),
      entry({ seq: 2, matchedRule: matchedLayered(10, "general"), flagsSet: ["turn:local"], sigHash: "b3" }),
      entry({ seq: 3, thenMiss: ["general:global:11"], thenMissAvailability: ["general:global:11"], sigHash: "b4" }),
    ],
  }
  return [game0, game1]
}

/** 与 pfTraces 逐键一致的 summary（交叉核对应 0 处不一致） */
function pfSummary(): Record<string, unknown> {
  return {
    planId: PF_GENERAL_ID,
    games: 2,
    perRuleHits: {
      "single:A:global:5": 2,
      "general:global:7": 2,
      "general:global:10": 3,
      "general:global:11": 1,
    },
    perRuleThenMiss: { "general:global:11": 1 },
    perRuleThenMissAvailability: { "general:global:11": 1 },
    perRuleThenMissPreviewFiltered: {},
  }
}

function pfSidecar(extraSingles: Array<Record<string, unknown>> = []): Record<string, unknown> {
  return {
    version: "PlanPortfolioV1",
    generalPlan: "plans/general.r0.json",
    singles: [
      { opponentDeckCode: "deckA", label: "A", planRef: "plans/single.A.r0.json" },
      { opponentDeckCode: "deckB", label: "B", planRef: "plans/single.B.r0.json" },
      ...extraSingles,
    ],
    lineage: { generalId: PF_GENERAL_ID, singles: { A: PF_SINGLE_A_ID, B: PF_SINGLE_B_ID } },
    portfolioId: "pf0portfolio0",
    resolved: {
      generalId: PF_GENERAL_ID,
      singles: {
        A: { opponentDeckCode: "deckA", planId: PF_SINGLE_A_ID },
        B: { opponentDeckCode: "deckB", planId: PF_SINGLE_B_ID },
      },
    },
    routing: "single:A",
  }
}

/** 合成 portfolio run 目录：sidecar + 归档 general（plan.side0.json）+ 各 single 树落 plansDir */
async function writePortfolioRun(opts: {
  runDir: string
  plansDir: string
  sidecar: Record<string, unknown>
  traces: unknown[]
  summary: unknown
}): Promise<string> {
  await mkdir(opts.runDir, { recursive: true })
  await mkdir(opts.plansDir, { recursive: true })
  const json = (v: unknown): string => `${JSON.stringify(v, null, 2)}\n`
  await writeFile(join(opts.runDir, "plan.side0.json"), json(pfGeneralPlan()), "utf-8")
  await writeFile(join(opts.runDir, "portfolio.side0.json"), json(opts.sidecar), "utf-8")
  if (opts.summary !== null) await writeFile(join(opts.runDir, "summary.json"), json(opts.summary), "utf-8")
  for (let i = 0; i < opts.traces.length; i++) {
    const dir = join(opts.runDir, `game-${String(i + 1).padStart(4, "0")}`)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, traceFileNameOf(0)), json(opts.traces[i]), "utf-8")
  }
  await writeFile(join(opts.plansDir, "general.r0.json"), json(pfGeneralPlan()), "utf-8")
  await writeFile(join(opts.plansDir, "single.A.r0.json"), json(pfSingleAPlan()), "utf-8")
  await writeFile(join(opts.plansDir, "single.B.r0.json"), json(pfSingleBPlan()), "utf-8")
  return opts.runDir
}

async function loadPortfolioReport(runDir: string) {
  const input = await loadChainStatsRun(runDir, 0)
  expect(input.mode).toBe("portfolio")
  const p = input as ChainStatsPortfolioRunInput
  return {
    input: p,
    report: buildChainStatsPortfolioReport({
      runDir: p.runDir,
      side: p.side,
      trees: p.trees,
      portfolioId: p.portfolioId,
      routing: p.routing,
      unresolvedLayers: p.unresolvedSingles,
      traces: p.gameTraces.map((g) => g.entries),
      games: p.gameTraces.length,
      summary: p.summary,
      warnings: p.warnings,
    }),
  }
}

describe("plan:chain-stats（portfolio 两层组合）", () => {
  let tmp: string
  let runDir: string

  beforeAll(async () => {
    tmp = await mkdtemp(join(tmpdir(), "chain-stats-pf-"))
    runDir = await writePortfolioRun({
      runDir: join(tmp, "run-pf"),
      plansDir: join(tmp, "run-pf", "plans"),
      sidecar: pfSidecar(),
      traces: pfTraces(),
      summary: pfSummary(),
    })
  })

  afterAll(async () => {
    await rm(tmp, { recursive: true, force: true })
  })

  it("装载：general 树取归档 plan.side0.json，single 树按 manifest 引用解析", async () => {
    const { input } = await loadPortfolioReport(runDir)
    expect(input.mode).toBe("portfolio")
    expect(input.portfolioId).toBe("pf0portfolio0")
    expect(input.routing).toEqual({ mode: "single", label: "A" })
    expect(input.plan.planId).toBe(PF_GENERAL_ID)
    expect(input.trees.map((t) => [t.layer, t.planId, t.source])).toEqual([
      ["general", PF_GENERAL_ID, "run-dir"],
      ["single:A", PF_SINGLE_A_ID, "run-dir"],
      ["single:B", PF_SINGLE_B_ID, "run-dir"],
    ])
    expect(input.unresolvedSingles).toEqual([])
    expect(input.gameTraces).toHaveLength(2)
  })

  it("跨层链：single:A 写旗标 / general 读 → crossLayer=true；本层链 crossLayer=false", async () => {
    const { report } = await loadPortfolioReport(runDir)
    expect(report.planId).toBe(PF_GENERAL_ID)
    expect(report.chains.map((c) => c.flag)).toEqual(["game:onlyA", "game:shared", "turn:local"])

    const shared = report.chains.find((c) => c.flag === "game:shared")!
    expect(shared.layers).toEqual(["general", "single:A"])
    expect(shared.crossLayer).toBe(true)
    expect(shared.writers.map((w) => w.ruleRef)).toEqual(["single:A:global:5"])
    expect(shared.readers.map((r) => r.ruleRef)).toEqual(["general:global:7"])
    // 计数按层前缀归属：writer 命中落 single:A 层行、reader 命中落 general 层行
    expect(shared.writers[0]).toMatchObject({ hits: 2, thenMiss: 0, constraint: 0 })
    expect(shared.readers[0]).toMatchObject({ hits: 2, everEvaluated: true, diluted: false })
    expect(shared.flagsSet).toBe(2)
    expect(shared.conversion).toBeCloseTo(1, 10)
    expect(shared.netContribution).toBeNull() // 无正反读对

    const local = report.chains.find((c) => c.flag === "turn:local")!
    expect(local.layers).toEqual(["general"])
    expect(local.crossLayer).toBe(false)
    expect(local.writers.map((w) => w.ruleRef)).toEqual(["general:global:10"])
    expect(local.readers.map((r) => r.ruleRef)).toEqual(["general:global:11"])
    expect(local.writers[0].hits).toBe(3)
    expect(local.readers[0].hits).toBe(1)
    expect(local.flagsSet).toBe(3)
    expect(local.conversion).toBeCloseTo(1 / 3, 10)

    const onlyA = report.chains.find((c) => c.flag === "game:onlyA")!
    expect(onlyA.layers).toEqual(["single:A"])
    expect(onlyA.crossLayer).toBe(false)
    expect(onlyA.readers).toEqual([])
    expect(onlyA.conversion).toBe(0)
  })

  it("组合级判据：跨层合并后 dead-end/orphan 归零，totals 按层化归因键聚合", async () => {
    const { report } = await loadPortfolioReport(runDir)
    expect(report.zeroChainPlan).toBe(false)
    // general 读 game:shared 在组合层不是 orphan（single:A 写了它）；single:A 的写在该树内是 dead-end
    expect(report.deadEndFlagList).toEqual(["game:onlyA"])
    expect(report.orphanReadFlagList).toEqual([])
    expect(report.orphanReaderRefList).toEqual([])
    expect(report.totals).toEqual({
      flagsSet: 5,
      chainRules: 5,
      deadEndFlags: 1,
      orphanReads: 0,
      dilutedReaders: 0,
      inversePairs: 0,
    })
  })

  it("每棵树一个 zeroChainPlan，组合级 zeroChainLayers 计数", async () => {
    const { report } = await loadPortfolioReport(runDir)
    const p = report.portfolio!
    expect(p.portfolioId).toBe("pf0portfolio0")
    expect(p.routed).toEqual({ mode: "single", label: "A" })
    expect(p.unresolvedLayers).toEqual([])
    expect(p.layers.map((l) => [l.layer, l.planId, l.chains, l.zeroChainPlan, l.deadEndFlags, l.orphanReads])).toEqual([
      ["general", PF_GENERAL_ID, 1, false, 0, 1],
      ["single:A", PF_SINGLE_A_ID, 2, false, 2, 0],
      ["single:B", PF_SINGLE_B_ID, 0, true, 0, 0],
    ])
    expect(p.zeroChainLayers).toBe(1)
  })

  it("计数来源：summary 权威 + 层前缀归属 + unattributedRules 为空", async () => {
    const { report } = await loadPortfolioReport(runDir)
    expect(report.counting.fieldSource).toEqual({
      hits: "summary",
      thenMiss: "summary",
      availability: "summary",
      previewFiltered: "summary",
    })
    expect(report.counting.mismatches).toEqual([])
    expect(report.counting.entries).toBe(10)
    expect(report.counting.unattributedRules).toEqual([])
    // flagsSet 逐名计数不分层
    const shared = report.chains.find((c) => c.flag === "game:shared")!
    expect(shared.flagsSet).toBe(2)
    expect(report.warnings.some((w) => w.includes("跨层链 1 条"))).toBe(true)
    expect(report.warnings.some((w) => w.includes("组合内 1 层无旗标链"))).toBe(true)
    // 单树模式的护栏行被 portfolio 护栏替换
    expect(report.guards.some((g) => g.includes("直接报错"))).toBe(false)
    expect(report.guards.some((g) => g.includes("crossLayer"))).toBe(true)
  })

  it("report.md：portfolio 分节 + 逐链层标注", async () => {
    const { report } = await loadPortfolioReport(runDir)
    const md = renderChainStatsMarkdown(report)
    expect(md).toContain("## portfolio（两层组合）")
    expect(md).toContain("- portfolioId: pf0portfolio0 ｜ 本 run routing: single:A")
    expect(md).toContain("- 层数 3（general + 2 single）｜ zeroChainLayers 1（无链层数）")
    expect(md).toContain("| single:B | pf-single-b | 0 | yes | 0 | 0 | 0 |")
    expect(md).toContain("### `game:shared`（scope=game ｜ layers=general, single:A ｜ crossLayer=true）")
    expect(md).toContain("### `turn:local`（scope=turn ｜ layers=general ｜ crossLayer=false）")
    expect(md).toContain("> ⚠ zeroChainLayers=1：single:B 无旗标链（0链计数+1，逐层判据）。")
  })

  it("single 计划在祖先目录 → 有界搜索命中并告警溯源（run 目录不归档 single 树的真实形态）", async () => {
    const base = join(tmp, "search-layout")
    const searchRun = join(base, "battles", "run-pf-search")
    const plansDir = join(base, "portfolios", "plans")
    await writePortfolioRun({
      runDir: searchRun,
      plansDir,
      sidecar: pfSidecar(),
      traces: pfTraces(),
      summary: pfSummary(),
    })
    await rm(join(searchRun, "plans"), { recursive: true, force: true })
    const { input, report } = await loadPortfolioReport(searchRun)
    expect(input.trees.map((t) => [t.layer, t.source])).toEqual([
      ["general", "run-dir"],
      ["single:A", "search"],
      ["single:B", "search"],
    ])
    expect(input.warnings.some((w) => w.includes("祖先目录搜索命中"))).toBe(true)
    expect(report.chains.find((c) => c.flag === "game:shared")!.crossLayer).toBe(true)
  })

  // P2-4①（2026-09-17）：本用例要沿祖先目录做**有界搜索**去找一个不存在的
  // `plans/single.C.r0.json`（模拟"single 树不落 run 目录"的真实形态），是全文件最重的 IO
  // 用例——全量跑并发下实测 2.4s（同文件次重 0.3s），冷启动/高负载曾达 ~4.7s，vitest 默认
  // 5s 超时余量仅 ~6% 且已在全量跑中 flake 过一次 ⇒ 显式放宽到 20s，不依赖默认值。
  it("planRef 不可解析 → 该层不进组合（unresolved 告警），其层前缀计数键进 unattributedRules", { timeout: 20000 }, async () => {
    const base = join(tmp, "unresolved")
    const uRun = join(base, "run-pf-unresolved")
    await writePortfolioRun({
      runDir: uRun,
      plansDir: join(uRun, "plans"),
      sidecar: pfSidecar([{ opponentDeckCode: "deckC", label: "C", planRef: "plans/single.C.r0.json" }]),
      traces: pfTraces(),
      summary: {
        ...pfSummary(),
        perRuleHits: { ...(pfSummary().perRuleHits as Record<string, number>), "single:C:global:9": 1 },
      },
    })
    const { input, report } = await loadPortfolioReport(uRun)
    expect(input.trees.map((t) => t.layer)).toEqual(["general", "single:A", "single:B"])
    expect(input.unresolvedSingles).toEqual([{ label: "C", planRef: "plans/single.C.r0.json", planId: null }])
    expect(input.warnings.some((w) => w.includes("planRef 不可解析"))).toBe(true)
    expect(report.counting.unattributedRules).toEqual(["single:C:global:9"])
    expect(report.warnings.some((w) => w.includes("不在已装载层内"))).toBe(true)
    const md = renderChainStatsMarkdown(report)
    expect(md).toContain("未纳入组合的 single 层 1 个：C（planRef=plans/single.C.r0.json）")
    expect(md).toContain("perRule 键的层前缀不在已装载层内 1 个（single:C:global:9）")
  })

  it("routing = general-only：报告顶层落 general-only，各 single 树仍逐层评估", async () => {
    const base = join(tmp, "general-only")
    const gRun = join(base, "run-pf-go")
    const goTraces = pfTraces().map((t) => {
      const trace = t as { routing?: string; entries: Array<{ matchedRule?: { layer?: string } }> }
      return {
        ...trace,
        routing: "general-only",
        entries: trace.entries.filter((e) => e.matchedRule?.layer !== "single"),
      }
    })
    await writePortfolioRun({
      runDir: gRun,
      plansDir: join(gRun, "plans"),
      sidecar: { ...pfSidecar(), routing: "general-only" },
      traces: goTraces,
      summary: pfSummary(),
    })
    const { input, report } = await loadPortfolioReport(gRun)
    expect(input.routing).toEqual({ mode: "general-only" })
    expect(report.portfolio!.routed).toEqual({ mode: "general-only" })
    expect(report.portfolio!.layers.map((l) => l.layer)).toEqual(["general", "single:A", "single:B"])
    expect(renderChainStatsMarkdown(report)).toContain("- portfolioId: pf0portfolio0 ｜ 本 run routing: general-only")
  })

  it("sidecar 缺 routing → 回落 trace meta 的 routing + 告警", async () => {
    const base = join(tmp, "routing-fallback")
    const fRun = join(base, "run-pf-rf")
    const sidecar = { ...pfSidecar() }
    delete sidecar.routing
    await writePortfolioRun({
      runDir: fRun,
      plansDir: join(fRun, "plans"),
      sidecar,
      traces: pfTraces(),
      summary: pfSummary(),
    })
    const { input } = await loadPortfolioReport(fRun)
    expect(input.routing).toEqual({ mode: "single", label: "A" })
    expect(input.warnings.some((w) => w.includes("按 trace meta 的 routing=single:A 处理"))).toBe(true)
  })
})
