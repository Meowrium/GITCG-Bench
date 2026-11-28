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
 * L1-4 解决方案 3「自进化臂恢复 oracle 读数（可选臂）」——`--evidence oracle-lite` 的单测。
 *
 * 覆盖（任务要求的四条验收）：
 * ① 三模式断言分支（`checkEvidenceHygiene`）：engine-only 拒（任何 plan_eval* ⇒ leak）/
 *    oracle-lite 收聚合、逐点不入读取面 / oracle 不变（不做断言）；
 * ② oracle-lite **绝不打开逐点明细**：注入读取器记录被打开的全部路径（并对其抛错），
 *    断言读取面 = 聚合产物子集；最强的等价证据 = 同目录下 `extractFullDigest` /
 *    `extractDecisionEvidence` 的 oracle-lite 输出与 engine-only **逐字节相同**，
 *    而 oracle 臂在同目录能读到 blunder / oracle 对照列（证明是门控而非数据缺失）；
 * ③ 聚合渲染：有 run 级汇总 / 有离线聚合旁档（visitGap 分位）/ 无聚合产物（降级一行不阻断）；
 * ③b（2026-10-09 收尾批 ②b）：**portfolio 层化形态**——逐组分节 + 逐层归组（`general:` /
 *    `single:<label>:` 前缀分组、无前缀键单列 `n/a`）；有/无聚合产物的组各自的渲染与降级行；
 *    单树臂不传 options ⇒ 渲染**逐字节不变**（整段精确串钉扎）；
 * ④ off 臂（engine-only）逐字节回归：digest 行精确串钉扎 + 聚合段恒空（不外泄到旧臂）。
 * 纯离线：全部 fixtures 在 tmpdir 里现造，零网络、零 LLM。
 */

import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import {
  checkEvidenceHygiene,
  downstreamPointwiseMode,
  extractDecisionEvidence,
  extractFullDigest,
  extractOracleLiteReadout,
  findPointwiseEvalArtifacts,
  formatOracleLiteAggregateSection,
  formatOracleLiteLayerLines,
  oracleLiteLayerOfKey,
  promptVariantMode,
  readsPointwiseEval,
  type OracleLitePortfolioContext,
  type OracleLiteReadout,
} from "./evidence-extract.js"
import {
  isOracleLiteAggregateV1,
  loadPointwiseEvalDetails,
  oracleLiteAggregateFromDetails,
  oracleLiteAggregateFromSummary,
  oracleLiteFileNames,
  outDirInsideRunDir,
  visitGapQuantiles,
} from "./oracle-lite-aggregate.js"
import type { PlanTraceFile } from "../trace.js"

const tmpDirs: string[] = []

async function mkTmp(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

afterAll(async () => {
  for (const d of tmpDirs) await rm(d, { recursive: true, force: true })
})

/** 最小 trace：两个 action 决策点（便于逐字节钉扎行渲染；无 stateSignature ⇒ "(no state)"） */
function fixtureTrace(): PlanTraceFile {
  return {
    version: "PlanTraceV1",
    planId: "p",
    parentPlanId: null,
    seed: 1,
    deckCodes: null,
    side: 0,
    opponentPolicy: "baseline",
    entries: [
      {
        seq: 0, round: 1, turn: 0, method: "action", stateLogIndex: null, phaseId: null,
        candidateCount: 3,
        matchedRule: { scope: "global", priority: 10, reason: "r" },
        fallbackUsed: false,
        chosen: { actionCase: "declareEnd" },
        notes: [],
        threat: { maxDamage: 9, lethal: true },
        thenMiss: ["global:20"],
      },
      {
        seq: 1, round: 1, turn: 0, method: "action", stateLogIndex: null, phaseId: null,
        candidateCount: 2,
        matchedRule: null,
        fallbackUsed: true,
        fallbackPolicy: "conservative",
        chosen: { actionCase: "declareEnd" },
        notes: [],
      },
    ],
    summary: {
      result: "loss",
      rounds: 1,
      decisionCounts: { total: 2, ruleMatched: 1, fallback: 1 },
      coverage: 1 / 2,
      perMethod: {},
      perRuleHits: { "global:10": 1 },
      perRuleThenMiss: { "global:20": 1 },
      perRuleThenMissAvailability: {},
      perRuleThenMissPreviewFiltered: {},
    },
  }
}

/** 逐点 eval 明细（plan:eval 的单局产物形状；seq0 是一个 blunder） */
function fixtureDetails(withVisitGap = true): unknown {
  return {
    config: { tau: 0.1, determinizations: 8, simulations: 64, timeBudgetMs: 500 },
    points: [
      {
        seq: 0, round: 1, turn: 0, stateSignature: null, matchedRule: "global:10",
        chosen: { actionCase: "declareEnd" },
        oracleBest: JSON.stringify({ actionCase: "declareEnd" }),
        visitGap: withVisitGap ? 0.9 : null, isBlunder: true, isDivergence: true, alignmentMiss: false,
      },
      {
        seq: 1, round: 1, turn: 0, stateSignature: null, matchedRule: null,
        chosen: { actionCase: "declareEnd" },
        oracleBest: JSON.stringify({ actionCase: "declareEnd" }),
        visitGap: withVisitGap ? 0.2 : null, isBlunder: false, isDivergence: false, alignmentMiss: true,
      },
    ],
  }
}

/** run 级汇总（plan_eval_summary.json 形状） */
function fixtureSummary(): unknown {
  return {
    config: { tau: 0.1, determinizations: 8, simulations: 64, timeBudgetMs: 500 },
    games: 2,
    totalPoints: 40,
    comparablePoints: 38,
    totalBlunders: 19,
    totalDivergences: 25,
    totalAlignmentMisses: 2,
    blunderRate: 0.5,
    perRule: { "global:10": { points: 10, blunders: 5 }, "global:30": { points: 8, blunders: 6 } },
  }
}

/** 造一个「聚合 + 逐点明细俱全」的 run 目录（真实 plan:eval 产物的目录形状） */
async function fixtureRunDir(): Promise<string> {
  const dir = await mkTmp("oracle-lite-")
  await mkdir(join(dir, "game-0001"), { recursive: true })
  await writeFile(join(dir, "game-0001", "plan_trace.json"), JSON.stringify(fixtureTrace()))
  await writeFile(join(dir, "summary.json"), JSON.stringify({ games: 2 }))
  await writeFile(join(dir, "plan.side0.json"), JSON.stringify({ planId: "p" }))
  await writeFile(join(dir, "plan_eval_summary.json"), JSON.stringify(fixtureSummary()))
  await writeFile(join(dir, "game-0001", "plan_eval.json"), JSON.stringify(fixtureDetails()))
  return dir
}

describe("三模式断言矩阵（checkEvidenceHygiene；engine-only 拒 / oracle-lite 收聚合 / oracle 不变）", () => {
  it("engine-only：任何 plan_eval*（含聚合）⇒ leak，逐字节沿用旧断言通道", async () => {
    const dir = await fixtureRunDir()
    const verdict = await checkEvidenceHygiene(dir, "engine-only")
    expect(verdict.kind).toBe("leak")
    if (verdict.kind !== "leak") throw new Error("unreachable")
    expect(verdict.artifacts.length).toBe(2)
    expect(verdict.artifacts.some((p) => p.endsWith("plan_eval_summary.json"))).toBe(true)
    expect(verdict.artifacts.some((p) => p.includes("game-0001"))).toBe(true)
  })

  it("oracle-lite：聚合产物放行；逐点明细列入审计清单（不 fail-fast）", async () => {
    const dir = await fixtureRunDir()
    const verdict = await checkEvidenceHygiene(dir, "oracle-lite")
    expect(verdict.kind).toBe("aggregate-ok")
    if (verdict.kind !== "aggregate-ok") throw new Error("unreachable")
    expect(verdict.aggregateArtifacts.map((p) => basename(p))).toEqual(["plan_eval_summary.json"])
    expect(verdict.detailArtifacts.map((p) => basename(p))).toEqual(["plan_eval.json"])
    // 逐点明细的认定口径：plan_eval* 排除 plan_eval_summary*
    expect(await findPointwiseEvalArtifacts(dir)).toEqual(verdict.detailArtifacts)
  })

  it("oracle：不做任何断言（同一目录恒 ok），干净目录三模式都 ok", async () => {
    const dir = await fixtureRunDir()
    expect(await checkEvidenceHygiene(dir, "oracle")).toEqual({ kind: "ok" })
    const clean = await mkTmp("oracle-lite-clean-")
    expect(await checkEvidenceHygiene(clean, "engine-only")).toEqual({ kind: "ok" })
    expect(await checkEvidenceHygiene(clean, "oracle-lite")).toEqual({ kind: "aggregate-ok", aggregateArtifacts: [], detailArtifacts: [] })
    expect(await checkEvidenceHygiene(clean, "oracle")).toEqual({ kind: "ok" })
  })
})

describe("oracle-lite 读取面 = 只打开聚合产物（逐点明细物理不可达）", () => {
  it("注入读取器记录全部被打开的路径：只有两个候选聚合路径，零逐点路径", async () => {
    const dir = await fixtureRunDir()
    const opened: string[] = []
    const readout = await extractOracleLiteReadout(dir, 0, {
      readJson: async (p) => {
        // 逐点明细被打开即 = 泄漏面失守 ⇒ 直接炸（比事后断言更强的信号）
        if (/plan_eval(?!_summary)/.test(basename(p))) throw new Error(`leak: per-point detail opened: ${p}`)
        opened.push(p)
        const { readFile } = await import("node:fs/promises")
        try {
          return JSON.parse(await readFile(p, "utf-8")) as unknown
        } catch {
          return null
        }
      },
    })
    expect(opened).toEqual([
      join(dir, "plan_eval_summary.oracle-lite.json"),
      join(dir, "plan_eval_summary.json"),
    ])
    expect(readout.aggregate?.source).toBe("summary")
    expect(readout.sourceFile).toBe("plan_eval_summary.json")
    // 审计账：逐点明细存在（1 个）但不读
    expect(readout.detailCount).toBe(1)
  })

  it("只有逐点明细、无聚合 ⇒ aggregate=null（降级），读取器仍未打开任何逐点路径", async () => {
    const dir = await mkTmp("oracle-lite-detail-only-")
    await mkdir(join(dir, "game-0001"), { recursive: true })
    await writeFile(join(dir, "game-0001", "plan_eval.nn.json"), JSON.stringify(fixtureDetails()))
    const opened: string[] = []
    const readout = await extractOracleLiteReadout(dir, 0, {
      evalSuffix: "nn",
      label: "vs-hongniu",
      readJson: async (p) => {
        opened.push(p)
        return null
      },
    })
    expect(opened).toEqual([
      join(dir, "plan_eval_summary.oracle-lite.json"),
      join(dir, "plan_eval_summary.nn.json"),
    ])
    expect(readout.aggregate).toBeNull()
    expect(readout.label).toBe("vs-hongniu")
    expect(readout.detailCount).toBe(1)
  })

  it("离线聚合旁档（后缀一致时优先，携带 visitGap 分位）", async () => {
    const dir = await fixtureRunDir()
    await writeFile(join(dir, "plan_eval_summary.oracle-lite.json"), JSON.stringify({
      ...(oracleLiteAggregateFromDetails([fixtureDetails()], { side: 0, evalSuffix: null })),
    }))
    const readout = await extractOracleLiteReadout(dir, 0)
    expect(readout.aggregate?.source).toBe("offline-aggregate")
    expect(readout.sourceFile).toBe("plan_eval_summary.oracle-lite.json")
    // 后缀不一致（请求 nn，旁档记 null）⇒ 不用旁档，回落 run 级汇总（该后缀自己的汇总）
    await writeFile(join(dir, "plan_eval_summary.nn.json"), JSON.stringify(fixtureSummary()))
    const nn = await extractOracleLiteReadout(dir, 0, { evalSuffix: "nn" })
    expect(nn.aggregate?.source).toBe("summary")
    expect(nn.sourceFile).toBe("plan_eval_summary.nn.json")
    // 口径不符的旁档必须记账（不静默）
    expect(nn.sidecarSkipped).toEqual({
      file: "plan_eval_summary.oracle-lite.json",
      evalSuffix: null,
      requested: "nn",
    })
  })

  it("口径不符的旁档：段内一行英文审计说明（不采用、不静默），且不阻断渲染", async () => {
    const dir = await fixtureRunDir()
    await writeFile(join(dir, "plan_eval_summary.oracle-lite.json"), JSON.stringify(
      oracleLiteAggregateFromDetails([fixtureDetails()], { side: 0, evalSuffix: "nn" }),
    ))
    // 请求 ISMCTS（null）：旁档记 nn ⇒ 不采用；回落该目录的 plan_eval_summary.json
    const readout = await extractOracleLiteReadout(dir, 0)
    expect(readout.aggregate?.source).toBe("summary")
    expect(readout.aggregate?.evalSuffix).toBeNull()
    expect(readout.sidecarSkipped).toEqual({
      file: "plan_eval_summary.oracle-lite.json",
      evalSuffix: "nn",
      requested: null,
    })
    const section = formatOracleLiteAggregateSection([readout])
    expect(section).toContain("- source: plan_eval_summary.json (run-level re-evaluation summary")
    expect(section).toContain(
      "the offline aggregate sidecar plan_eval_summary.oracle-lite.json records evalSuffix=nn but this run requested evalSuffix=ISMCTS — NOT used",
    )
    expect(section).toContain("visitGap: n/a")
    // 口径一致时正常采用（同一目录、请求 nn）
    const matched = await extractOracleLiteReadout(dir, 0, { evalSuffix: "nn" })
    expect(matched.aggregate?.source).toBe("offline-aggregate")
    expect(matched.sidecarSkipped).toBeUndefined()
  })
})

describe("逐点面：oracle-lite ≡ engine-only（逐字节）且 oracle 臂仍能读到逐点（证明是门控）", () => {
  it("extractFullDigest / extractDecisionEvidence 两臂逐字节相同；off 臂行精确串钉扎", async () => {
    const dir = await fixtureRunDir()
    const lite = await extractFullDigest(dir, 0, { evidence: "oracle-lite", evalSuffix: "nn" })
    const off = await extractFullDigest(dir, 0, { evidence: "engine-only", evalSuffix: "nn" })
    expect(lite).toEqual(off)
    // off 臂（engine-only）逐字节回归：行渲染串精确钉扎
    expect(off.lines).toEqual([
      "[game-0001 seq0 t0] (no state) | global:10 | chose declareEnd | 威胁:dmg9/斩杀! | thenMiss:global:20",
      "[game-0001 seq1 t0] (no state) | <fallback> | chose declareEnd | <fallback:conservative>",
    ])
    expect(off.blunders).toBe(0)
    expect(off.totalPoints).toBe(2)
    expect(off.declareEnds).toBe(2)
    expect(off.fallbacks).toBe(1)
    for (const line of off.lines) expect(line).not.toMatch(/oracle|✗|✓| ~/u)

    const evLite = await extractDecisionEvidence(dir, 0, { evidence: "oracle-lite", evalSuffix: "nn" })
    const evOff = await extractDecisionEvidence(dir, 0, { evidence: "engine-only", evalSuffix: "nn" })
    expect(evLite).toEqual(evOff)
    expect(evLite.blunderLines).toEqual([])

    // oracle 对照：同一目录（含 game-0001/plan_eval.json）能读到 blunder 段与 oracle 列
    const evOracle = await extractDecisionEvidence(dir, 0)
    expect(evOracle.blunderLines.length).toBe(1)
    const digestOracle = await extractFullDigest(dir, 0)
    expect(digestOracle.blunders).toBe(1)
    expect(digestOracle.lines[0]).toContain("| oracle declareEnd gap=0.90 ✗")
    expect(digestOracle.lines[1]).toContain("oracle misaligned (excluded)")
  })

  it("口径翻译（下游只认两值）：逐点面 oracle-lite→engine-only；提示词家族 oracle-lite→oracle", () => {
    expect(readsPointwiseEval(undefined)).toBe(true)
    expect(readsPointwiseEval("oracle")).toBe(true)
    expect(readsPointwiseEval("oracle-lite")).toBe(false)
    expect(readsPointwiseEval("engine-only")).toBe(false)
    expect((["oracle", "oracle-lite", "engine-only"] as const).map(downstreamPointwiseMode))
      .toEqual(["oracle", "engine-only", "engine-only"])
    expect((["oracle", "oracle-lite", "engine-only"] as const).map(promptVariantMode))
      .toEqual(["oracle", "oracle", "engine-only"])
  })
})

describe("聚合读数渲染（formatOracleLiteAggregateSection）", () => {
  function readout(over: Partial<OracleLiteReadout> = {}): OracleLiteReadout {
    return { label: "run-a", aggregate: oracleLiteAggregateFromSummary(fixtureSummary(), { side: 0, evalSuffix: null }), sourceFile: "plan_eval_summary.json", detailCount: 1, ...over }
  }

  it("summary 来源：blunder 率 / alignmentMiss 率 / perRule 归因 + visitGap 不携带的显式降级", () => {
    const section = formatOracleLiteAggregateSection([readout()])
    expect(section).toContain("# Oracle aggregate readout (oracle-lite arm; aggregates only)")
    expect(section).toContain("never opened")
    expect(section).toContain("- source: plan_eval_summary.json (run-level re-evaluation summary")
    expect(section).toContain("does NOT carry the visitGap distribution")
    expect(section).toContain("games=2, points=40 (comparable=38), blunders=19 (blunderRate=50.0%), divergences=25, alignment-miss=2 (5.0% of points)")
    expect(section).toContain(`"global:30":{"points":8,"blunders":6}`)
    expect(section).toContain("visitGap: n/a")
    expect(section).toContain("1 per-point eval detail file(s) exist in this run dir but are NOT read")
  })

  it("离线聚合来源：visitGap 分位渲染；多组模式按组分节", () => {
    const agg = oracleLiteAggregateFromDetails([fixtureDetails()], { side: 0, evalSuffix: null })
    const onlyOffline = formatOracleLiteAggregateSection([
      { label: "vs-hongniu", aggregate: agg, sourceFile: "plan_eval_summary.oracle-lite.json", detailCount: 0 },
    ])
    expect(onlyOffline).toContain("offline aggregate over per-point detail (aggregate only — no per-point row crosses this boundary)")
    expect(onlyOffline).toContain("visitGap: p50=0.900 p90=0.900 max=0.900 mean=0.900 (n=1)")
    expect(onlyOffline).not.toContain("per-point eval detail file(s)") // 该组 detailCount=0 ⇒ 无审计行
    // 多组：按组分节；只有存在逐点明细的组出审计行（恰一处）
    const multiSection = formatOracleLiteAggregateSection([
      { label: "vs-hongniu", aggregate: agg, sourceFile: "plan_eval_summary.oracle-lite.json", detailCount: 0 },
      readout({ label: "vs-shuizao" }),
    ])
    expect(multiSection).toContain("## Opponent group vs-hongniu")
    expect(multiSection).toContain("## Opponent group vs-shuizao")
    expect(multiSection.split("per-point eval detail file(s)").length - 1).toBe(1)
  })

  it("无聚合产物 ⇒ 一行降级说明（不阻断、段非空）", () => {
    const section = formatOracleLiteAggregateSection([
      { label: "run-a", aggregate: null, detailCount: 3 },
    ])
    expect(section).toContain("no aggregate oracle artifact found in this run dir")
    expect(section).toContain("per-point detail is deliberately NOT used as a fallback")
    expect(section).toContain("3 per-point eval detail file(s) exist in this run dir but are NOT read")
    expect(section.startsWith("# Oracle aggregate readout")).toBe(true)
  })
})

// ── ②b：portfolio 层化形态（逐组分节 + 逐层归组）─────────────────────────

/** portfolio run 的聚合 fixtures：perRule 键带层前缀（batch-runner 层化）+ 一条意图键 + 一条 legacy 键 */
function fixturePortfolioSummary(): unknown {
  return {
    config: { tau: 0.1, determinizations: 8, simulations: 64, timeBudgetMs: 500 },
    games: 4,
    totalPoints: 60,
    comparablePoints: 58,
    totalBlunders: 21,
    totalDivergences: 30,
    totalAlignmentMisses: 2,
    blunderRate: 0.362,
    perRule: {
      "general:global:10": { points: 10, blunders: 5 },
      "general:phase:early_game:20": { points: 6, blunders: 1 },
      "single:hongniu:global:5": { points: 12, blunders: 9 },
      "single:hongniu:opening:0": { points: 4, blunders: 2 },
      "single:shuizao:global:7": { points: 8, blunders: 3 },
      "intent:p1:global:3": { points: 5, blunders: 1 },
      "global:99": { points: 3, blunders: 0 },
    },
  }
}

function portfolioReadout(label: string, aggregate: OracleLiteReadout["aggregate"]): OracleLiteReadout {
  return { label, aggregate, ...(aggregate === null ? {} : { sourceFile: "plan_eval_summary.json" }), detailCount: 0 }
}

/** portfolio 上下文：run-a 路由到 single:hongniu，run-b general-only */
function portfolioCtx(): OracleLitePortfolioContext {
  return {
    layersByLabel: new Map<string, readonly string[]>([
      ["run-a", ["general", "single:hongniu"]],
      ["run-b", ["general"]],
    ]),
    routedLayerByLabel: new Map([
      ["run-a", "single:hongniu"],
      ["run-b", "general"],
    ]),
  }
}

describe("②b portfolio 层化：逐组分节 + 逐层归组（formatOracleLiteAggregateSection 的 portfolio 形态）", () => {
  it("单树臂逐字节不变：整段精确串钉扎（不传 options / 传空 options 都走这一形态）", () => {
    const readout: OracleLiteReadout = {
      label: "run-a",
      aggregate: oracleLiteAggregateFromSummary(fixtureSummary(), { side: 0, evalSuffix: null }),
      sourceFile: "plan_eval_summary.json",
      detailCount: 1,
    }
    const expected = [
      "# Oracle aggregate readout (oracle-lite arm; aggregates only)",
      "",
      "This arm reads **only aggregate** oracle artifacts — the run-level re-evaluation summary and, when present, an offline aggregate sidecar built from it. Per-point `plan_eval*` detail (which decision point was wrong, what the oracle preferred there) is **never opened** in this arm; that is the leakage boundary. So read these as an aggregate-level signal: how large the oracle disagreement is, and which rules carry the blame. `blunderRate` = oracle-disagreement points / comparable points (alignment-miss points are excluded from the denominator); the visitGap distribution is available only from the offline aggregate sidecar. Do **not** turn an aggregate number into a per-point claim.",
      "",
      "## Aggregate stats",
      "- source: plan_eval_summary.json (run-level re-evaluation summary (this artifact does NOT carry the visitGap distribution — per-point detail deliberately unread))",
      '- oracle: ISMCTS oracle, config={"tau":0.1,"determinizations":8,"simulations":64,"timeBudgetMs":500}',
      "- games=2, points=40 (comparable=38), blunders=19 (blunderRate=50.0%), divergences=25, alignment-miss=2 (5.0% of points)",
      '- perRule blame (top 2 of 2 by blunders; points/blunders per rule key): {"global:30":{"points":8,"blunders":6},"global:10":{"points":10,"blunders":5}}',
      "- visitGap: n/a (not carried by this aggregate artifact; per-point detail unread)",
      "- note: 1 per-point eval detail file(s) exist in this run dir but are NOT read by this arm (audit only).",
    ].join("\n")
    expect(formatOracleLiteAggregateSection([readout])).toBe(expected)
    expect(formatOracleLiteAggregateSection([readout], {})).toBe(expected)
    // 单树形态绝不含 portfolio 的段首说明与逐层行
    expect(expected).not.toContain("Portfolio mode:")
    expect(expected).not.toContain("layered blame")
  })

  it("portfolio 形态：组内按层键归组（general / single:<label> / 无前缀 n/a），flat 行保留且数字同源", () => {
    const section = formatOracleLiteAggregateSection(
      [portfolioReadout("run-a", oracleLiteAggregateFromSummary(fixturePortfolioSummary(), { side: 0, evalSuffix: null }))],
      { portfolio: portfolioCtx() },
    )
    // 段首说明（仅 portfolio 形态）
    expect(section).toContain("Portfolio mode: these evidence run dirs are two-layer")
    // flat 行原样保留（数字不变）
    expect(section).toContain("- perRule blame (top 7 of 7 by blunders; points/blunders per rule key): ")
    expect(section).toContain('"general:global:10":{"points":10,"blunders":5}')
    // 逐层行：general（无 routed 标注）
    expect(section).toContain("- layer general: 2 rule key(s), top 2 by blunders: ")
    expect(section).toContain('"general:global:10":{"points":10,"blunders":5}')
    expect(section).toContain('"general:phase:early_game:20":{"points":6,"blunders":1}')
    // 路由命中的 single 层带显式标注
    expect(section).toContain("- layer single:hongniu (routed in this run): 2 rule key(s), top 2 by blunders: ")
    expect(section).toContain('"single:hongniu:global:5":{"points":12,"blunders":9}')
    // 未声明但键面里出现的 single 层照样出行（按字典序追加）
    expect(section).toContain("- layer single:shuizao: 1 rule key(s), top 1 by blunders: ")
    // 无层前缀的键（intent 局部规则 / legacy）单列 n/a，绝不并进 general
    expect(section).toContain("- layer n/a: 2 rule key(s), top 2 by blunders: ")
    expect(section).toContain('"intent:p1:global:3":{"points":5,"blunders":1}')
    expect(section).toContain('"global:99":{"points":3,"blunders":0}')
    // 层行序：声明序（general → 该组 single）→ 其余层（字典序）→ n/a 恒末
    const layerOrder = section.split("\n")
      .filter((l) => l.startsWith("- layer "))
      .map((l) => /^- (layer [^\s:]+(?::[^\s:]+)?)/.exec(l)![1])
    expect(layerOrder).toEqual(["layer general", "layer single:hongniu", "layer single:shuizao", "layer n/a"])
  })

  it("声明了但该 run 没匹配上的层 ⇒ 一行显式「无归因」（不静默省略）；逐组分节按组头区分", () => {
    const section = formatOracleLiteAggregateSection(
      [
        portfolioReadout("run-b", oracleLiteAggregateFromSummary(fixturePortfolioSummary(), { side: 0, evalSuffix: null })),
      ],
      {
        // run-b 只声明 general，但键面里有 single:* ⇒ 那些层是"现推出"的，不出"无归因"行
        portfolio: {
          layersByLabel: new Map<string, readonly string[]>([["run-b", ["general", "single:hongniu"]]]),
          routedLayerByLabel: new Map([["run-b", "single:hongniu"]]),
        },
      },
    )
    expect(section).toContain("## Aggregate stats") // 单组 ⇒ 无组头（与单树同形）
    expect(section).toContain("- layer single:hongniu (routed in this run): 2 rule key(s)")
    // 「声明了但无键」的形态：清空 perRule 后 single:hongniu 无键 ⇒ 显式一行
    const empty = formatOracleLiteAggregateSection(
      [portfolioReadout("run-b", oracleLiteAggregateFromSummary({ ...(fixturePortfolioSummary() as Record<string, unknown>), perRule: { "general:global:1": { points: 2, blunders: 1 } } }, { side: 0, evalSuffix: null }))],
      { portfolio: { layersByLabel: new Map([["run-b", ["general", "single:hongniu"]]]), routedLayerByLabel: new Map([["run-b", "single:hongniu"]]) } },
    )
    expect(empty).toContain("- layer general: 1 rule key(s), top 1 by blunders: ")
    expect(empty).toContain("- layer single:hongniu (routed in this run): no rule key attributed to this layer in the aggregate (the layer never matched in these games, or the artifact predates layer-prefixed keys)")
    // 多组 ⇒ 逐组分节（组头仍是 run 目录；层行在各自组内）
    const multi = formatOracleLiteAggregateSection(
      [
        portfolioReadout("run-a", oracleLiteAggregateFromSummary(fixturePortfolioSummary(), { side: 0, evalSuffix: null })),
        portfolioReadout("run-b", null),
      ],
      { portfolio: portfolioCtx() },
    )
    expect(multi).toContain("## Opponent group run-a")
    expect(multi).toContain("## Opponent group run-b")
    const aBlock = multi.slice(multi.indexOf("## Opponent group run-a"), multi.indexOf("## Opponent group run-b"))
    const bBlock = multi.slice(multi.indexOf("## Opponent group run-b"))
    expect(aBlock).toContain("- layer general:")
    expect(aBlock).toContain("- layer single:hongniu (routed in this run):")
    expect(bBlock).not.toContain("- layer general:")
  })

  it("无聚合产物的组：降级行照旧 + 一行「本 run 参与的层」（portfolio 形态的增量信息）", () => {
    const section = formatOracleLiteAggregateSection(
      [portfolioReadout("run-a", null)],
      { portfolio: portfolioCtx() },
    )
    expect(section).toContain("no aggregate oracle artifact found in this run dir")
    expect(section).toContain("per-point detail is deliberately NOT used as a fallback")
    expect(section).toContain("- portfolio layers in this run (no aggregate readout for any of them): general, single:hongniu")
    // 无聚合 ⇒ 没有 perRule 图可归组 ⇒ 不出逐层行
    expect(section).not.toContain("- layer general:")
    // 单树臂同输入（不传 options）不含该行 ⇒ 旧臂逐字节不变
    expect(formatOracleLiteAggregateSection([portfolioReadout("run-a", null)])).not.toContain("portfolio layers in this run")
  })

  it("层键归组只走 rule-key.ts 的解析器（intent 前缀 / 裸键 ⇒ n/a；不臆造层）", () => {
    expect(oracleLiteLayerOfKey("general:global:10")).toBe("general")
    expect(oracleLiteLayerOfKey("single:hongniu:phase:burst:20")).toBe("single:hongniu")
    expect(oracleLiteLayerOfKey("intent:p1:global:3")).toBe("n/a")
    expect(oracleLiteLayerOfKey("intent:p1:script:0")).toBe("n/a")
    expect(oracleLiteLayerOfKey("global:99")).toBe("n/a")
    expect(oracleLiteLayerOfKey("add:single:x:global:1")).toBe("single:x")
    expect(oracleLiteLayerOfKey("垃圾键")).toBe("n/a")
    // 逐层渲染函数：无聚合 ⇒ 空数组（调用方据此零行）
    expect(formatOracleLiteLayerLines(portfolioReadout("run-a", null), portfolioCtx())).toEqual([])
  })
})

describe("离线聚合口径（oracle-lite-aggregate.ts 纯函数）", () => {
  it("visitGapQuantiles：线性插值分位 / 空集 null / 非有限值剔除", () => {
    expect(visitGapQuantiles([0, 1, 2, 3, 4])).toEqual({ p50: 2, p90: 3.6, max: 4, mean: 2, n: 5 })
    expect(visitGapQuantiles([])).toBeNull()
    expect(visitGapQuantiles([Number.NaN, Number.POSITIVE_INFINITY])).toBeNull()
    expect(visitGapQuantiles([0.5])).toEqual({ p50: 0.5, p90: 0.5, max: 0.5, mean: 0.5, n: 1 })
  })

  it("oracleLiteAggregateFromSummary：口径逐字段；visitGap 恒 null；畸形 ⇒ null", () => {
    const agg = oracleLiteAggregateFromSummary(fixtureSummary(), { side: 1, evalSuffix: "nn" })
    expect(agg).not.toBeNull()
    expect(isOracleLiteAggregateV1(agg)).toBe(true)
    expect(agg).toMatchObject({
      schema: "OracleLiteAggregateV1",
      source: "summary",
      perPointRead: false,
      side: 1,
      evalSuffix: "nn",
      games: 2,
      comparablePoints: 38,
      totalBlunders: 19,
      blunderRate: 0.5,
      totalAlignmentMisses: 2,
      alignmentMissRate: 0.05,
      visitGap: null,
    })
    expect(oracleLiteAggregateFromSummary(null, { side: 0 })).toBeNull()
    expect(oracleLiteAggregateFromSummary([1, 2], { side: 0 })).toBeNull()
    // 缺 blunderRate 时按 totalBlunders/comparablePoints 现算（不臆造）
    const partial = oracleLiteAggregateFromSummary({ totalPoints: 0, comparablePoints: 4, totalBlunders: 1 }, { side: 0 })!
    expect(partial.blunderRate).toBe(0.25)
    expect(partial.alignmentMissRate).toBe(0)
  })

  it("oracleLiteAggregateFromDetails：与 eval-game 逐字段同口径（alignmentMiss 排除、perRule 只收 comparable）", () => {
    const cfg = { tau: 0.1, determinizations: 8, simulations: 64, timeBudgetMs: 500 }
    const agg = oracleLiteAggregateFromDetails([
      {
        config: cfg,
        points: [
          { seq: 0, matchedRule: "global:10", visitGap: 0.8, isBlunder: true, isDivergence: true },
          { seq: 1, matchedRule: "global:30", visitGap: 0.1, isBlunder: false, isDivergence: false },
          // alignmentMiss 点：即便产物里带着 isBlunder/visitGap，也不进 blunder 率 / perRule / gap 分布
          { seq: 2, matchedRule: "global:10", visitGap: null, isBlunder: true, isDivergence: true, alignmentMiss: true },
        ],
      },
      { points: [{ seq: 0, matchedRule: null, visitGap: 0.4, isBlunder: false }] },
    ], { side: 0, evalSuffix: null })
    expect(agg).toMatchObject({
      source: "offline-aggregate",
      perPointRead: true,
      games: 2,
      totalPoints: 4,
      comparablePoints: 3,
      totalBlunders: 1,
      totalDivergences: 1,
      totalAlignmentMisses: 1,
      alignmentMissRate: 0.25,
    })
    expect(agg.blunderRate).toBeCloseTo(1 / 3, 10)
    expect(agg.perRule).toEqual({
      "global:10": { points: 1, blunders: 1 },
      "global:30": { points: 1, blunders: 0 },
      "<fallback>": { points: 1, blunders: 0 },
    })
    // visitGap 分布只取 comparable 且非 null（sorted [0.1, 0.4, 0.8]）
    expect(agg.visitGap?.n).toBe(3)
    expect(agg.visitGap?.p50).toBeCloseTo(0.4, 10)
    expect(agg.visitGap?.p90).toBeCloseTo(0.72, 10)
    expect(agg.visitGap?.max).toBe(0.8)
    expect(agg.visitGap?.mean).toBeCloseTo((0.1 + 0.4 + 0.8) / 3, 10)
    expect(agg.config).toEqual(cfg)
    // 畸形输入永不抛
    expect(oracleLiteAggregateFromDetails([null, 3, {}, { points: [null] }], { side: 0 }).games).toBe(2)
  })

  it("oracleLiteFileNames：三产物命名（含 side1 与后缀），与 evidence-extract 读取侧同源", () => {
    expect(oracleLiteFileNames(0, undefined)).toEqual({
      detail: "plan_eval.json", summary: "plan_eval_summary.json", sidecar: "plan_eval_summary.oracle-lite.json",
    })
    expect(oracleLiteFileNames(1, "nn")).toEqual({
      detail: "plan_eval.nn.side1.json", summary: "plan_eval_summary.nn.side1.json", sidecar: "plan_eval_summary.oracle-lite.side1.json",
    })
  })

  it("loadPointwiseEvalDetails：只给离线聚合器用（按 game 目录序、缺文件跳过）", async () => {
    const dir = await mkTmp("oracle-lite-load-")
    await mkdir(join(dir, "game-0001"), { recursive: true })
    await mkdir(join(dir, "game-0002"), { recursive: true })
    await writeFile(join(dir, "game-0001", "plan_eval.json"), JSON.stringify(fixtureDetails()))
    // game-0002 缺文件 ⇒ 跳过；非 game-* 目录不看
    const details = await loadPointwiseEvalDetails(dir, 0, undefined)
    expect(details.length).toBe(1)
    expect(await loadPointwiseEvalDetails(join(dir, "nope"), 0, undefined)).toEqual([])
  })

  it("outDirInsideRunDir：源 run 目录零写入不变量（相等/子树 ⇒ true）", () => {
    const run = join(tmpdir(), "runs", "d0-cross")
    expect(outDirInsideRunDir(run, run)).toBe(true)
    expect(outDirInsideRunDir(run, join(run, "agg"))).toBe(true)
    expect(outDirInsideRunDir(run, join(tmpdir(), "runs", "agg"))).toBe(false)
    // 前缀相似的兄弟目录不得误判为"在内"
    expect(outDirInsideRunDir(run, join(tmpdir(), "runs", "d0-cross-agg"))).toBe(false)
  })
})
