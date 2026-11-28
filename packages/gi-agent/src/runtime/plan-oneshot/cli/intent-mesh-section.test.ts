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
 * intent-mesh-section（P3 交付物 ②）测试：
 * ① **验收 ①**：合成 mesh run 目录 → `# Intent mesh` 注入段与 `plan:mesh-stats` 的
 *    report.md **逐字段一致**（两个出口同一装配点 `buildMeshReportOf` + 同一批行渲染函数；
 *    测试用**两套独立解析器**分别读段文本与 md 文本，再比字段表——不是自己比自己）；
 * ② 段形态：逐意图/逐边/拓扑行 + `chains:` 子节（旗标链行逐字段仍是 chain-stats 口径）+ 零态行；
 * ③ **验收 ④**：降级路径（run 目录缺 plan / 目录不存在）→ 一行降级说明、不抛错、不阻断；
 * ④ 源码级接线测试：CLI/reflect 真用同一装配点（防「写了但没接」）。
 */

import { afterAll, describe, expect, it } from "vitest"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { DecisionRuleV1, GamePlanV1 } from "../game-plan-v1.js"
import type { GamePlanV2 } from "../game-plan-v2.js"
import type { PlanTraceEntry, PlanTraceFile } from "../trace.js"
import { MESH_SCRIPTS_HEADER, meshPatchableLine, meshScriptLines, renderMeshStatsMarkdown, type MeshStatsRunReport } from "../mesh-stats.js"
import {
  countFailedMeshGroups,
  countMeshEdges,
  countMeshFiredEdges,
  countMeshIntents,
  countZeroIntentGroups,
  formatIntentMeshSection,
  loadIntentMeshGroups,
} from "./intent-mesh-section.js"
import { renderMeshStatsMarkdownWithScripts } from "./mesh-stats-markdown.js"
import { buildMeshReportOf, entryToMeshTrace, loadMeshStatsRun } from "./mesh-stats-io.js"

const HERE = dirname(fileURLToPath(import.meta.url))
const PLAN_ID = "mesh-section-fixture"
const TEMP_DIRS: string[] = []

afterAll(async () => {
  for (const d of TEMP_DIRS) await rm(d, { recursive: true, force: true })
})

/** V2 fixture：2 意图（setup_a → burst_b 一条声明边）+ 1 条旗标链（global:10 写 / global:20 读） */
function meshPlan(): GamePlanV2 {
  const rules: DecisionRuleV1[] = [
    { priority: 10, when: [], then: { action_case: "useSkill", skill_type: "elemental_skill" }, setsTurn: ["combo"], reason: "flag writer" },
    { priority: 20, when: [{ field: "plan.turnFlag.combo", op: "==", value: true }], then: { action_case: "useSkill", skill_type: "burst" }, reason: "flag reader" },
  ]
  return {
    version: "GamePlanV2",
    planId: PLAN_ID,
    parentPlanId: null,
    createdAt: "2026-09-15T00:00:00.000Z",
    author: "test",
    context: { deckCode: "fixture-deck", opponent: { kind: "unknown_deck" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 5, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules,
    fallback: { policy: "conservative" },
    intents: [
      {
        id: "setup_a",
        kind: "setup",
        entry_when: [{ field: "self.active.energy", op: "<", value: 2 }],
        entry_priority: 100,
        rules: [{ priority: 10, when: [], then: { action_case: "useSkill", skill_type: "elemental_skill" }, reason: "ramp", sets: ["ramped"] }],
        next: [{ condition: [{ field: "plan.flag.ramped", op: "==", value: true }], to: "burst_b", priority: 100 }],
        horizon: { max: 1 },
        evidence: { source: "skeleton", confidence: 0.9 },
      },
      {
        id: "burst_b",
        kind: "burst",
        entry_when: [{ field: "self.active.energy", op: ">=", value: 2 }],
        entry_priority: 90,
        rules: [{ priority: 5, when: [], then: { action_case: "useSkill", skill_type: "burst" }, reason: "payoff" }],
      },
    ],
  }
}

/** V1 fixture：零意图层（zeroIntentPlans 的静态腿） */
function v1Plan(): GamePlanV1 {
  const { intents: _intents, version: _version, ...rest } = meshPlan()
  return { ...rest, version: "GamePlanV1", rules: [{ priority: 3, when: [{ field: "round", op: "<=", value: 2 }], then: { action_case: "declareEnd" }, reason: "no intents" }] }
}

interface TraceSpec {
  matched?: { scope: "global" | "phase" | "opening" | "script"; priority: number; layer?: "general" | "single" | "intent"; layerLabel?: string; intentId?: string; scriptStep?: number }
  thenMiss?: string[]
  thenMissAvailability?: string[]
  flagsSet?: string[]
  intent?: PlanTraceEntry["intent"]
  intentVerdict?: PlanTraceEntry["intentVerdict"]
  /** 方案 B P2：条目级脚本事件（trace 的 `script` 键；透传判据见 `entryToMeshTrace`） */
  script?: PlanTraceEntry["script"]
}

function traceJson(planId: string, entries: readonly TraceSpec[]): PlanTraceFile {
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
        ...(e.matched.intentId !== undefined ? { intentId: e.matched.intentId } : {}),
        ...(e.matched.scriptStep !== undefined ? { scriptStep: e.matched.scriptStep } : {}),
      },
    fallbackUsed: e.matched === undefined,
    chosen: null,
    notes: [],
    ...(e.thenMiss !== undefined ? { thenMiss: e.thenMiss } : {}),
    ...(e.thenMissAvailability !== undefined ? { thenMissAvailability: e.thenMissAvailability } : {}),
    ...(e.flagsSet !== undefined ? { flagsSet: e.flagsSet } : {}),
    ...(e.intent !== undefined ? { intent: e.intent } : {}),
    ...(e.intentVerdict !== undefined ? { intentVerdict: e.intentVerdict } : {}),
    ...(e.script !== undefined ? { script: e.script } : {}),
  }))
  return { version: "PlanTraceV1", planId, side: 0, entries: full } as unknown as PlanTraceFile
}

/**
 * trace：setup_a 内 2 个决策 → setup_a→burst_b 边点火（那次决策归属 setup_a，D-a）
 * → burst_b 内 0 个决策、判定 cap → 全局链 2 条（旗标写 + 读）。
 */
function meshTrace(): PlanTraceEntry[] {
  return traceJson(PLAN_ID, [
    { matched: { scope: "global", priority: 10, layer: "intent", intentId: "setup_a" }, intent: { id: "setup_a", transition: "entry", from: null, actions: 0, entryPriority: 100 } },
    { matched: { scope: "global", priority: 10, layer: "intent", intentId: "setup_a" }, intent: { id: "setup_a", transition: null, from: null, actions: 1 } },
    { matched: { scope: "global", priority: 5, layer: "intent", intentId: "burst_b" }, intent: { id: "burst_b", transition: "edge", from: "setup_a", actions: 0 } },
    {
      matched: undefined,
      intent: { id: null, transition: "max_actions_reached", from: "burst_b", actions: 1 },
      intentVerdict: { id: "burst_b", verdict: "max_actions_reached" },
    },
    { matched: { scope: "global", priority: 10 }, flagsSet: ["turn:combo"], intent: { id: null, transition: null, from: null, actions: 0 } },
    { matched: { scope: "global", priority: 20 }, intent: { id: null, transition: null, from: null, actions: 0 } },
  ]).entries
}

function summaryJson(): Record<string, unknown> {
  return {
    planId: PLAN_ID,
    games: 1,
    wins: 1,
    losses: 0,
    draws: 0,
    winRate: 1,
    avgRounds: 5,
    avgCoverage: 1,
    fallbackRate: 0,
    perGame: [],
    perRuleHits: { "intent:setup_a:global:10": 2, "intent:burst_b:global:5": 1, "global:10": 1, "global:20": 1 },
    perRuleThenMiss: {},
    perRuleThenMissAvailability: {},
    perRuleThenMissPreviewFiltered: {},
  }
}

async function makeRunDir(plan: GamePlanV1 | GamePlanV2, trace: PlanTraceEntry[] | null): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "gi-intent-mesh-"))
  TEMP_DIRS.push(dir)
  await writeFile(join(dir, "plan.side0.json"), `${JSON.stringify(plan, null, 2)}\n`, "utf-8")
  await writeFile(join(dir, "summary.json"), `${JSON.stringify(summaryJson(), null, 2)}\n`, "utf-8")
  if (trace !== null) {
    await mkdir(join(dir, "game-0001"), { recursive: true })
    await writeFile(join(dir, "game-0001", "plan_trace.json"), `${JSON.stringify({ version: "PlanTraceV1", planId: plan.planId, side: 0, entries: trace }, null, 2)}\n`, "utf-8")
  }
  return dir
}

const SECTION_HEADER = "# Intent mesh (mechanical; per-intent and per-edge readouts for the current plan — entries/actions/verdicts come from the intent trace keys, local rules from intent:<id>:global:<p>; the trailing chains: subsection keeps the flag-chain readouts of the former \"# Flag chains\" section unchanged)"
const MESH_ZERO = "no intent layer in this plan (zeroIntentPlans) — the tree declares no intents/edges"
const CHAIN_ZERO = "no flag chains in this plan (zeroChainPlan) — the tree has no sets/setsTurn writers or plan.flag/plan.turnFlag readers"

describe("formatIntentMeshSection（合成 mesh run 目录端到端）", () => {
  it("逐意图/逐边/拓扑行 + chains 子节（字段序 = §7.1 模板）", async () => {
    const dir = await makeRunDir(meshPlan(), meshTrace())
    const groups = await loadIntentMeshGroups([{ label: "mirror", dir }], 0)
    expect(countMeshIntents(groups)).toBe(2)
    expect(countMeshEdges(groups)).toBe(1)
    expect(countMeshFiredEdges(groups)).toBe(1)
    expect(countZeroIntentGroups(groups)).toBe(0)
    expect(countFailedMeshGroups(groups)).toBe(0)
    const lines = formatIntentMeshSection(groups).split("\n")
    expect(lines[0]).toBe(SECTION_HEADER)
    expect(lines[1]).toBe("")
    expect(lines[2]).toBe(
      "intent setup_a kind=setup entry=100 — entries 1 — actions 1/1/1 — verdicts s0/f0/i0/cap0"
      + " — rules [intent:setup_a:global:10 hits2/thenMiss0(av0,pf0,c0)]",
    )
    expect(lines[3]).toBe(
      "intent burst_b kind=burst entry=90 — entries 0 — actions 0/0/0 — verdicts s0/f0/i0/cap1"
      + " — rules [intent:burst_b:global:5 hits1/thenMiss0(av0,pf0,c0)]",
    )
    // D-a：边点火那次决策算 setup_a（源意图）⇒ 分母 3、fireRate 1/3
    expect(lines[4]).toBe("edge setup_a -> burst_b [prio 100] — fires 1 — fireRate 0.33")
    expect(lines[5]).toBe("unreachable intents [] — unreachable edges [] — orphan intents [] — entry shadowed []")
    // P3.5：可 patch 目标一行（紧跟拓扑行；从实际 mesh 渲染）
    expect(lines[6]).toBe(
      "patchable: intents [setup_a, burst_b] via revise_intent/remove_intent (add: add_intent)"
      + "; edges [setup_a->burst_b@100] via revise_edge"
      + "; local rules [intent:setup_a:global:10, intent:burst_b:global:5] via revise/remove/add (ruleRef intent:<id>:global:<p>)",
    )
    expect(lines[7]).toBe("")
    expect(lines[8]).toBe("chains:")
    expect(lines[9]).toBe(
      "chain turn:combo — writers [global:10 hits1/thenMiss0(av0,constraint0)] → readers [global:20 hits1]"
      + " — flagsSet 1 — conversion 1.00 — netContribution n/a — everEvaluated [20:true]",
    )
    // 段文本无中文（prompt 英文纪律）
    expect(lines.join("\n")).not.toMatch(/[\u4e00-\u9fff]/)
  })

  it("零意图树（V1）：一行 zeroIntentPlans 说明 + chains 子节仍照常", async () => {
    const dir = await makeRunDir(v1Plan(), meshTrace())
    const groups = await loadIntentMeshGroups([{ label: "mirror", dir }], 0)
    expect(countZeroIntentGroups(groups)).toBe(1)
    const lines = formatIntentMeshSection(groups).split("\n")
    expect(lines[2]).toBe(MESH_ZERO)
    expect(lines[3]).toBe("")
    expect(lines[4]).toBe("chains:")
    expect(lines[5]).toBe(CHAIN_ZERO)
    // 零意图态不出 patchable 行（无可 patch 目标）
    expect(lines.some((l) => l.startsWith("patchable:"))).toBe(false)
  })

  it("多组：逐组 `## Opponent group: <label>` 分节（单组省略组头）", async () => {
    const a = await makeRunDir(meshPlan(), meshTrace())
    const b = await makeRunDir(v1Plan(), meshTrace())
    const groups = await loadIntentMeshGroups([{ label: "mirror", dir: a }, { label: "hongniu", dir: b }], 0)
    const lines = formatIntentMeshSection(groups).split("\n")
    expect(lines[2]).toBe("## Opponent group: mirror")
    expect(lines[4].startsWith("intent setup_a kind=setup ")).toBe(true)
    expect(lines).toContain("## Opponent group: hongniu")
    expect(lines).toContain(MESH_ZERO)
  })

  it("验收 ④ 降级：run 目录缺 plan.side0.json → 一行降级说明（不抛错，其余组照常）", async () => {
    const broken = await mkdtemp(join(tmpdir(), "gi-intent-mesh-broken-"))
    TEMP_DIRS.push(broken)
    await writeFile(join(broken, "summary.json"), "{}\n", "utf-8")
    const ok = await makeRunDir(meshPlan(), meshTrace())
    const groups = await loadIntentMeshGroups([{ label: "broken", dir: broken }, { label: "ok", dir: ok }], 0)
    expect(countFailedMeshGroups(groups)).toBe(1)
    const text = formatIntentMeshSection(groups)
    const degrade = text.split("\n").find((l) => l.startsWith("intent mesh unavailable for this run directory — "))
    expect(degrade).toBeDefined()
    expect(degrade).toContain("plan.side0.json")
    expect(degrade).toContain("reflection continues without them")
    expect(degrade).toContain("not a plan:batch product?")
    expect(text).toContain("intent setup_a kind=setup ")
    // 降级组不出 patchable 行：混合段里只有 ok 组那一行（装载失败 ⇒ 无可 patch 目标可渲染）
    expect(text.split("\n").filter((l) => l.startsWith("patchable:"))).toHaveLength(1)
    // prompt 英文纪律：loader 的中文原文只留在 error 字段，不进段文本
    expect(degrade).not.toMatch(/[一-鿿]/)
    expect(groups.find((g) => g.label === "broken")?.error).toMatch(/[一-鿿]/)
  })

  it("验收 ④ 降级：目录根本不存在 → 仍是一行降级说明", async () => {
    const groups = await loadIntentMeshGroups([{ label: "ghost", dir: join(tmpdir(), "gi-definitely-missing-mesh-dir") }], 0)
    expect(countFailedMeshGroups(groups)).toBe(1)
    const lines = formatIntentMeshSection(groups).split("\n")
    expect(lines[0]).toBe(SECTION_HEADER)
    expect(lines[2].startsWith("intent mesh unavailable for this run directory — ")).toBe(true)
    // 单组降级 = 段只有 3 行（标题 + 空行 + 降级行）
    expect(lines).toHaveLength(3)
  })
})

// ── 验收 ①：段文本 ≡ CLI 的 report.md（两套独立解析器逐字段比对）─────────

interface IntentFields {
  kind: string
  entry: string
  entries: string
  actions: string
  verdicts: string
  rules: string
}

/** 段文本解析器（裸行形态） */
function parseSectionMesh(text: string): { intents: Map<string, IntentFields>; edges: Map<string, string>; topology: string | null; patchable: string | null } {
  const intents = new Map<string, IntentFields>()
  const edges = new Map<string, string>()
  let topology: string | null = null
  let patchable: string | null = null
  for (const line of text.split("\n")) {
    const i = /^intent (\S+) kind=(\S+) entry=(\S+) — entries (\d+) — actions (\S+) — verdicts (\S+) — rules (\[.*\])$/.exec(line)
    if (i) {
      intents.set(i[1], { kind: i[2], entry: i[3], entries: i[4], actions: i[5], verdicts: i[6], rules: i[7] })
      continue
    }
    const e = /^edge (\S+ -> \S+) \[prio (\S+)\] — fires (\d+) — fireRate (\S+)(.*)$/.exec(line)
    if (e) {
      edges.set(e[1], `${e[2]}|${e[3]}|${e[4]}${e[5]}`)
      continue
    }
    if (line.startsWith("unreachable intents [")) topology = line
    if (line.startsWith("patchable: ")) patchable = line
  }
  return { intents, edges, topology, patchable }
}

/** report.md 解析器（`- ` 前缀行形态；独立于段解析器） */
function parseMarkdownMesh(text: string): { intents: Map<string, IntentFields>; edges: Map<string, string>; topology: string | null; patchable: string | null } {
  const intents = new Map<string, IntentFields>()
  const edges = new Map<string, string>()
  let topology: string | null = null
  let patchable: string | null = null
  for (const raw of text.split("\n")) {
    if (!raw.startsWith("- intent ") && !raw.startsWith("- edge ") && !raw.startsWith("- unreachable intents [") && !raw.startsWith("- patchable: ")) continue
    const line = raw.slice(2)
    const i = /^intent (\S+) kind=(\S+) entry=(\S+) — entries (\d+) — actions (\S+) — verdicts (\S+) — rules (\[.*\])$/.exec(line)
    if (i) {
      intents.set(i[1], { kind: i[2], entry: i[3], entries: i[4], actions: i[5], verdicts: i[6], rules: i[7] })
      continue
    }
    const e = /^edge (\S+ -> \S+) \[prio (\S+)\] — fires (\d+) — fireRate (\S+)(.*)$/.exec(line)
    if (e) {
      edges.set(e[1], `${e[2]}|${e[3]}|${e[4]}${e[5]}`)
      continue
    }
    if (line.startsWith("unreachable intents [")) topology = line
    if (line.startsWith("patchable: ")) patchable = line
  }
  return { intents, edges, topology, patchable }
}

describe("验收 ①：注入段与 plan:mesh-stats 的 report.md 逐字段一致", () => {
  it("同一 run 目录：段解析表 == md 解析表（意图/边/拓扑/patchable 四张表全等）", async () => {
    const dir = await makeRunDir(meshPlan(), meshTrace())
    const loaded = await loadMeshStatsRun(dir, 0)
    const report = buildMeshReportOf(loaded) // CLI 的装配点（同一函数）
    const md = renderMeshStatsMarkdown(report) // CLI 落盘的 report.md 正文
    const section = formatIntentMeshSection(await loadIntentMeshGroups([{ label: "mirror", dir }], 0))

    const fromSection = parseSectionMesh(section)
    const fromMd = parseMarkdownMesh(md)
    expect(fromSection.intents.size).toBeGreaterThanOrEqual(2)
    expect(fromSection.edges.size).toBeGreaterThanOrEqual(1)
    expect([...fromSection.intents.entries()]).toEqual([...fromMd.intents.entries()])
    expect([...fromSection.edges.entries()]).toEqual([...fromMd.edges.entries()])
    expect(fromSection.topology).toBe(fromMd.topology)
    // P3.5：可 patch 目标行也在两侧逐字节一致（同判据 + 同渲染函数）
    expect(fromSection.patchable).not.toBeNull()
    expect(fromSection.patchable).toBe(fromMd.patchable)
    expect(fromSection.patchable).toContain("intents [setup_a, burst_b]")
    expect(fromSection.patchable).toContain("edges [setup_a->burst_b@100]")
    expect(fromSection.patchable).toContain("local rules [intent:setup_a:global:10, intent:burst_b:global:5]")
    // 字段值同时对得上报告模型本身（防两处渲染一起漂移）
    expect(fromSection.intents.get("setup_a")).toEqual({
      kind: "setup",
      entry: "100",
      entries: "1",
      actions: "1/1/1",
      verdicts: "s0/f0/i0/cap0",
      rules: "[intent:setup_a:global:10 hits2/thenMiss0(av0,pf0,c0)]",
    })
    expect(fromSection.edges.get("setup_a -> burst_b")).toBe("100|1|0.33")
    expect(report.counters).toMatchObject({ intents: 2, intentEdges: 1, edgeFires: 1, meshUnreachableEdges: 0, meshOrphanIntents: 0, zeroIntentPlans: 0 })
    // md 的 counters 行与报告对象同源
    expect(md).toContain(`- counters: intents=${report.counters.intents} intentEdges=${report.counters.intentEdges}`)
    expect(md).toContain(`- reachable intents [${report.static.reachableIntents.join(", ")}]`)
  })

  it("零意图树的段与 md 也是同一张表（zeroIntentPlans 行两侧一致）", async () => {
    const dir = await makeRunDir(v1Plan(), meshTrace())
    const report = buildMeshReportOf(await loadMeshStatsRun(dir, 0))
    const md = renderMeshStatsMarkdown(report)
    const section = formatIntentMeshSection(await loadIntentMeshGroups([{ label: "mirror", dir }], 0))
    expect(section).toContain(MESH_ZERO)
    expect(md).toContain(`- ${MESH_ZERO}`)
    expect(report.zeroIntentPlan).toBe(true)
    // 零意图态两侧都不出 patchable 行
    expect(section).not.toContain("patchable:")
    expect(md).not.toContain("patchable:")
  })
})

describe("可 patch 目标行（P3.5：读数段里显式给出动作空间）", () => {
  it("单树非零态出行；零意图态与 portfolio 态都不出（判据单一来源 = meshPatchableLine）", async () => {
    const dir = await makeRunDir(meshPlan(), meshTrace())
    const report = buildMeshReportOf(await loadMeshStatsRun(dir, 0))
    expect(report.mode).toBe("single")
    expect(meshPatchableLine(report)).toContain("patchable: intents [setup_a, burst_b]")
    // 零意图态：无目标可 patch
    expect(meshPatchableLine({ ...report, static: { ...report.static, zeroIntent: true } })).toBeNull()
    // portfolio 态：顶层 intentDecls/trace 只覆盖 general 层，而意图层 op 需 layer 键 ⇒ 不出单树形态的行
    expect(meshPatchableLine({ ...report, mode: "portfolio" })).toBeNull()
  })
})

describe("接线测试（源码级；防「写了但没接」）", () => {
  it("CLI 与 reflect 都用同一装配点（loadMeshStatsRun + buildMeshReportOf + 渲染器）", async () => {
    const cli = await readFile(join(HERE, "run-plan-mesh-stats.ts"), "utf-8")
    expect(cli).toContain("loadMeshStatsRun(args.runDir, args.side)")
    expect(cli).toContain("buildMeshReportOf(input)")
    // 方案 B P2：report.md 走装配层（核心侧 renderMeshStatsMarkdown + scripts: 子节）
    expect(cli).toContain("renderMeshStatsMarkdownWithScripts(report)")
    const md = await readFile(join(HERE, "mesh-stats-markdown.ts"), "utf-8")
    expect(md).toContain("renderMeshStatsMarkdown(report)")
    const reflect = await readFile(join(HERE, "run-plan-reflect.ts"), "utf-8")
    expect(reflect).toContain("loadIntentMeshGroups(groups.map((g) => ({ label: g.label, dir: g.dir })), args.side)")
    expect(reflect).toContain("formatIntentMeshSection(meshGroups)")
    expect(reflect).toContain("${intentMeshSection}")
  })

  it("package.json 注册 plan:mesh-stats", async () => {
    const pkg = await readFile(join(HERE, "..", "..", "..", "..", "package.json"), "utf-8")
    expect(pkg).toContain('"plan:mesh-stats": "gnx src/runtime/plan-oneshot/cli/run-plan-mesh-stats.ts"')
  })
})

describe("方案 B P2：`scripts:` 子节（有/无脚本数据两态；无数据逐字节退化）", () => {
  /** V2 fixture + 一个带脚本的意图（两步；静态声明面覆盖全部步） */
  function scriptPlan(): GamePlanV2 {
    const plan = meshPlan()
    return {
      ...plan,
      intents: [
        {
          id: "burst_setup",
          kind: "setup",
          entry_when: [{ field: "self.active.energy", op: "<", value: 2 }],
          entry_priority: 100,
          rules: [{ priority: 7, when: [], then: { action_case: "declareEnd" }, reason: "intent-local fallback" }],
          script: {
            steps: [
              { id: "buff_food", then: { action_case: "playCard", card_tag: "food" }, reason: "step 0: open the buff window", on_step_miss: "fallback-to-rules" },
              { id: "burst_now", checkpoint: [{ field: "self.active.energy", op: ">=", value: 2 }], then: { action_case: "useSkill", skill_type: "burst" }, reason: "step 1: burst with the buff on", on_checkpoint_fail: "fallback-to-rules" },
            ],
            after_exhausted: "restart",
          },
          evidence: { source: "author", confidence: 0.5 },
        },
      ],
    }
  }

  it("无脚本数据 ⇒ 子节整体省略，段文本与 P1 逐字节相同（连空 scripts: 标题都不允许）", async () => {
    const dir = await makeRunDir(meshPlan(), meshTrace())
    const groups = await loadIntentMeshGroups([{ label: "mirror", dir }], 0)
    const report = groups[0]!.report!
    // 旧产物 / 无 script 的计划：报告上没有 scripts 面 ⇒ 子节行 = []
    expect(meshScriptLines(report.trace)).toEqual([])
    const text = formatIntentMeshSection(groups)
    expect(text).not.toContain("scripts:")
    // 段末仍是 chains 子节（P1 形态逐字节不变：既有精确行号用例已钉住 lines[8]/lines[9]）
    expect(text.split("\n").at(-1)).toContain("chain turn:combo")
    // report.md 侧同样逐字节退化
    expect(renderMeshStatsMarkdownWithScripts(report)).toBe(renderMeshStatsMarkdown(report))
  })

  it("有脚本数据 ⇒ 注入段与 report.md 都出 `scripts:` 子节（行 = 核心侧同一渲染函数）", async () => {
    // 两步脚本：step 0 被消费（advance）、step 1 一次 checkpoint_fail（fallback）+ 一次消费后耗尽（restart）
    const entries = traceJson(PLAN_ID, [
      { matched: { scope: "script", priority: 0, layer: "intent", intentId: "burst_setup", scriptStep: 0 }, script: { intent: "burst_setup", step: 0, event: "advance", id: "buff_food" }, intent: { id: "burst_setup", transition: "entry", from: null, actions: 0, entryPriority: 100 } },
      { matched: undefined, script: { intent: "burst_setup", step: 1, event: "checkpoint_fail", policy: "fallback-to-rules", id: "burst_now" }, intent: { id: "burst_setup", transition: null, from: null, actions: 1 } },
      { matched: { scope: "script", priority: 1, layer: "intent", intentId: "burst_setup", scriptStep: 1 }, script: { intent: "burst_setup", step: 1, event: "advance", id: "burst_now" }, intent: { id: "burst_setup", transition: null, from: null, actions: 2 } },
      { matched: undefined, script: { intent: "burst_setup", step: 2, event: "exhausted" }, intent: { id: "burst_setup", transition: null, from: null, actions: 2 } },
    ]).entries
    const dir = await makeRunDir(scriptPlan(), entries)
    const groups = await loadIntentMeshGroups([{ label: "mirror", dir }], 0)
    const report = groups[0]!.report!
    // ① 数据面：scripts 读到位（意图/步数/耗尽行为 + 逐步行）
    expect(report.trace.scripts?.map((s) => s.id)).toEqual(["burst_setup"])
    expect(report.trace.scripts?.[0]?.steps).toBe(2)
    expect(report.trace.scripts?.[0]?.afterExhausted).toBe("restart")
    // ② 注入段：`scripts:` 子节接在 chains 之后（标题 = 核心侧 MESH_SCRIPTS_HEADER）
    const lines = formatIntentMeshSection(groups).split("\n")
    const headerAt = lines.indexOf(MESH_SCRIPTS_HEADER)
    expect(headerAt).toBeGreaterThan(lines.indexOf("chains:"))
    const scriptLine = lines[headerAt + 1]!
    expect(scriptLine).toContain("script intent burst_setup steps=2 after_exhausted=restart")
    // step 0 的 checkpoint 省略 ⇒ 恒真，行内标 `taut`；step 1 的 checkpoint_fail **不是** then-miss
    // （§4.4：checkpoint 从未求值 then ⇒ 记 thenMiss 是假信号）⇒ 该步 thenMiss 仍为 0
    expect(scriptLine).toContain("intent:burst_setup:script:0(id=buff_food) hits1/thenMiss0(av0,pf0,c0,taut) ev adv1/miss0/cf0/ab0")
    expect(scriptLine).toContain("intent:burst_setup:script:1(id=burst_now) hits1/thenMiss0(av0,pf0,c0) ev adv1/miss0/cf1/ab0")
    expect(scriptLine).toContain("tail exhausted1/restart0")
    // 段文本无中文（prompt 英文纪律）
    expect(lines.join("\n")).not.toMatch(/[\u4e00-\u9fff]/)
    // ③ report.md 同源：同一行渲染函数产出（装配层只决定位置/缩进）
    const md = renderMeshStatsMarkdownWithScripts(report)
    expect(md).toContain(`## ${MESH_SCRIPTS_HEADER} 子节`)
    expect(md).toContain(`- ${scriptLine}`)
  })

  it("容错：scripts 键缺失 ⇒ 空（不伪造、不抛错）⇒ 两个出口都逐字节退化", async () => {
    const dir = await makeRunDir(meshPlan(), meshTrace())
    const report = (await loadIntentMeshGroups([{ label: "mirror", dir }], 0))[0]!.report!
    const broken = { ...report, trace: { ...report.trace, scripts: undefined } } as unknown as MeshStatsRunReport
    expect(meshScriptLines(broken.trace)).toEqual([])
    expect(renderMeshStatsMarkdownWithScripts(broken)).toBe(renderMeshStatsMarkdown(broken))
    // ⚠️ 非数组形态（只可能来自手改 JSON）会由核心侧 `meshScriptLines` 抛错——本批不改核心侧；
    // 生产路径上 `scripts` 恒由 `buildMeshReportOf` 产出（数组或 undefined），故不构造该态。
  })

  it("接线测试（源码级）：两处装配都用核心侧 meshScriptLines / MESH_SCRIPTS_HEADER（单一实现）", async () => {
    const sectionSrc = await readFile(join(HERE, "intent-mesh-section.ts"), "utf-8")
    expect(sectionSrc).toContain("const scriptLines = meshScriptLines(group.report.trace)")
    expect(sectionSrc).toContain('...(scriptLines.length === 0 ? [] : ["", MESH_SCRIPTS_HEADER, ...scriptLines]),')
    const cliSrc = await readFile(join(HERE, "run-plan-mesh-stats.ts"), "utf-8")
    expect(cliSrc).toContain("renderMeshStatsMarkdownWithScripts(report)")
    const mdSrc = await readFile(join(HERE, "mesh-stats-markdown.ts"), "utf-8")
    expect(mdSrc).toContain("meshScriptLines(report.trace)")
    expect(mdSrc).toContain("if (lines.length === 0) return base")
    // 旧的本地适配器已删除（单一实现纪律：不得留第二份行渲染）
    await expect(readFile(join(HERE, "mesh-script-section.ts"), "utf-8")).rejects.toThrow()
  })
})

describe("P1-5：disabled 子读经 mesh-stats-io 透传（trace 条目 → MeshTraceEntry → 行渲染）", () => {
  it("方案 B P2：条目级 `script` 键原样透传（缺键不落键）——漏透传 ⇒ scripts: 子节恒空", () => {
    const [withScript, withoutScript] = meshTrace()
    const script = { intent: "setup_a", step: 0, event: "advance" as const, id: "s1" }
    const mapped = entryToMeshTrace({ ...withScript!, script })
    expect(mapped.script).toEqual(script)
    expect("script" in entryToMeshTrace(withoutScript!)).toBe(false)
  })

  it("entryToMeshTrace 原样带上 thenMissDisabled（缺键不落键），意图行渲染出 `,dN`", async () => {
    // setup_a 的局部规则 10：thenMiss 3 处（availability 2，其中 disabled 1 = 被控档）
    const entries = meshTrace()
    entries[0] = {
      ...entries[0],
      thenMiss: ["intent:setup_a:global:10", "intent:setup_a:global:10", "intent:setup_a:global:10"],
      thenMissAvailability: ["intent:setup_a:global:10", "intent:setup_a:global:10"],
      thenMissDisabled: ["intent:setup_a:global:10"],
    }
    const dir = await makeRunDir(meshPlan(), entries)
    const loaded = await loadMeshStatsRun(dir, 0)
    // ① 透传：IO 映射后 disabled 键在位（缺键的旧条目则不带该键）
    const mapped = loaded.gameTraces[0]!.entries[0]!
    expect(mapped.thenMissDisabled).toEqual(["intent:setup_a:global:10"])
    expect("thenMissDisabled" in loaded.gameTraces[0]!.entries[1]!).toBe(false)
    // ② 接线：意图局部规则行的细分读数与渲染都吃到了它（constraint 不变 = 3 − 2 − 0）
    const report = buildMeshReportOf(loaded)
    const row = report.trace.intents.find((i) => i.id === "setup_a")!.rules.find((r) => r.ruleRef === "intent:setup_a:global:10")!
    expect(row).toMatchObject({ hits: 2, thenMiss: 3, availability: 2, previewFiltered: 0, disabled: 1, constraint: 1 })
    const section = formatIntentMeshSection(await loadIntentMeshGroups([{ label: "mirror", dir }], 0))
    expect(section).toContain("intent:setup_a:global:10 hits2/thenMiss3(av2,pf0,d1,c1)")
  })
})
