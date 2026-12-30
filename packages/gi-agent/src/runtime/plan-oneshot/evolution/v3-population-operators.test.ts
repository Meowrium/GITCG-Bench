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
 * v3-population-operators 的契约测试：**零外网、零真实调用**（LLM 端口全部脚本化）。
 *
 * 钉住的是"算子自称做了但实际没做"的每一类：
 * 1. crossover 的 provenance 造假 / 单父独演 / 复制当改进 / 只改 reason；
 * 2. ME1 写树（禁树，任意深度）；
 * 3. ME2 产出 legacy mesh 或与 h* 雷同；
 * 4. ME2 偷偷带 trainingDirs（契约禁止）；
 * 5. Mental 臂请求沙盒（本臂无模拟）；
 * 6. 产物契约 `V3PopArtifact{dir,portfolio,behaviorId,mechanism,summary?}` 真的落盘并可被生产 loader 装载。
 */

import { existsSync, readFileSync } from "node:fs"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { computePlanId, type PlanIdInput } from "../validate.js"
import type { GamePlanV1 } from "../game-plan-v1.js"
import type { V3ConfigV1 } from "./v3-config.js"
import "@gi-tcg/core/builder"
import {
  createV3PopulationOperators,
  crossoverNarrowGlobalBackboneIssues,
  DEFAULT_V3_POP_FALLBACK,
  DEFAULT_V3_POP_PREDICTIONS,
  defaultV3OperatorPrompts,
  me2GuardrailIssues,
  me2NarrowGlobalBackboneIssues,
  metaInsightIssues,
  normalizeV3PopArtifactPlan,
  operatorPlanValidationIssues,
  planUnitIndex,
  persistV3OperatorFailureTranscript,
  semanticPlanOf,
  splitConcatenatedJsonObjects,
  thinkingHistoryWordCount,
  thinkingHistoryIssue,
  generalLayerIssues,
  verifyCrossoverPayload,
  V3_META_INSIGHT_SCHEMA,
  V3_CROSSOVER_RESULT_SCHEMA,
  V3_INSIGHT_MAPPING_SCHEMA,
  V3_OPERATOR_ME1_TIMING_GUARDRAIL,
  V3_OPERATOR_ME2_GUARDRAIL,
  V3_OPERATOR_ME2_NARROW_GLOBAL_GUARD_HINT,
  V3_OPERATOR_STRICT_SCHEMA_HINT,
  V3OperatorError,
  type V3MetaInsight,
  type V3OperatorLlmPort,
  type V3OperatorPrompts,
} from "./v3-population-operators.js"

// ── 固定事实 ──────────────────────────────────────────────────────────────

const OWN_DECK = "BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB"
const GAME_VERSION = "v6.6.0"
const OPP_A = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

function makeConfig(overrides: Partial<V3ConfigV1> = {}): V3ConfigV1 {
  return {
    schema: "plan-evolution-v3/1",
    runId: "run-pop-ops-test",
    arm: "v3-me-mental",
    gameVersion: GAME_VERSION,
    rounds: 2,
    deckCode: OWN_DECK,
    outDir: "output/v3",
    seedPoolsPath: "configs/seed-pools.json",
    publicOpponents: [
      { id: "ref-a", deckCode: OPP_A, planPath: "refs/a.plan.json", planId: "aaaaaaaaaaa1" },
      { id: "ref-b", deckCode: "AnDgyQkMApCw24gOCJCA6Z0OCaDQ6rMOC9Aw9rgPC9CA/rsQCyGwC7wQC7HAD8cQDPAA", planPath: "refs/b.plan.json", planId: "aaaaaaaaaaa2" },
    ],
    evolutionOpponents: [
      { id: "train", opponents: [{ id: "train-1", deckCode: OPP_A, planPath: "train/t1.plan.json", planId: "bbbbbbbbbbb1" }] },
    ],
    crn: { gamesPerOpponentPerRound: 2, seedsFromEvidencePool: true },
    caps: { games: 4096, calls: 4096, tokens: 40_000_000 },
    models: { author: { model: "fixture-model", maxTokens: 4096 } },
    metrics: { setPath: "configs/metric-set.json", metricIds: ["hp_adv_r1"] },
    population: { n0: 4, npop: 3, k: 3, neRounds: 2, meRounds: 1, pcStart: 0.7, pcEnd: 0.5 },
    ...overrides,
  }
}

/** 合法原生 V2 General（过 `auditNativeV2Shape` + `intentMeshIssues` + 生产 loader） */
function makeGeneral(overrides: {
  intentId?: string
  entryPriority?: number
  rulePriority?: number
  reason?: string
  extraRule?: boolean
} = {}): GamePlanV1 {
  const base = {
    version: "GamePlanV2",
    planId: "",
    parentPlanId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    author: "fixture",
    context: { gameVersion: GAME_VERSION, deckCode: OWN_DECK, opponent: { kind: "unknown_deck" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 5, confidence: 0.5, keyThreats: ["fixture"] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules: [
      {
        priority: overrides.rulePriority ?? 50,
        when: [{ field: "round", op: ">=", value: 1 }],
        then: { action_case: "declareEnd" },
        reason: overrides.reason ?? "fixture 收尾",
      },
      ...(overrides.extraRule === true
        ? [{
          priority: 60,
          when: [{ field: "dice.total", op: ">=", value: 3 }],
          then: { action_case: "useSkill" },
          reason: "fixture 第二条规则",
        }]
        : []),
    ],
    intents: [
      {
        id: overrides.intentId ?? "setup",
        entry_priority: overrides.entryPriority ?? 100,
        entry_when: [],
        rules: [
          {
            priority: 5,
            when: [],
            then: { action_case: "useSkill" },
            reason: "fixture 意图规则",
          },
        ],
      },
    ],
    fallback: { policy: "conservative" },
  }
  return { ...base, planId: computePlanId(base as unknown as PlanIdInput) } as unknown as GamePlanV1
}

const cleanup: string[] = []
async function makeOutDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "v3-pop-ops-"))
  cleanup.push(dir)
  return dir
}
afterEach(async () => {
  for (const dir of cleanup.splice(0)) await rm(dir, { recursive: true, force: true })
})

/** 脚本化 LLM：按顺序回包；记录每次请求（用来断言提示词不泄漏） */
function scriptedLlm(replies: readonly string[]): V3OperatorLlmPort & { readonly seen: { system: string; user: string }[] } {
  const seen: { system: string; user: string }[] = []
  let index = 0
  const port = (async (request: { system: string; user: string }) => {
    seen.push({ system: request.system, user: request.user })
    const content = replies[Math.min(index, replies.length - 1)]!
    index += 1
    return { content }
  }) as unknown as V3OperatorLlmPort & { seen: typeof seen }
  Object.assign(port, { seen })
  return port
}

const PROMPTS: V3OperatorPrompts = { crossover: "CROSSOVER", metaInsight: "META", insightMapping: "MAPPING" }

/** 合法 TH：700 个汉字 ÷ 2.65 ≈ 264 计量词（落在 200–300） */
const TH = "设计说明".repeat(175)

function json(value: unknown): string {
  return JSON.stringify(value)
}

// ── crossover ─────────────────────────────────────────────────────────────

describe("crossover（2 父 + provenance + 至少一处改进）", () => {
  const parentA = { planId: "parentA000001", plan: makeGeneral({ intentId: "setup", rulePriority: 50 }) }
  const parentB = { planId: "parentB000001", plan: makeGeneral({ intentId: "pressure", rulePriority: 70, extraRule: true }) }

  /**
   * 真正"混血"的子代：opening 沿用两父相同的写法 + 取 parentB 的 `intent:pressure` +
   * 一条两父都没有的 novel 规则（priority 45）。这样它既不同于 A 也不同于 B，
   * provenance 才有两父贡献与一处 novel 改进可谈。
   */
  function mixedChild(): GamePlanV1 {
    const base = {
      ...(parentB.plan as unknown as Record<string, unknown>),
      rules: [
        {
          priority: 45,
          when: [{ field: "round", op: ">=", value: 2 }],
          then: { action_case: "declareEnd" },
          reason: "novel：两父都没有的 R2 收尾闸",
        },
      ],
    }
    return { ...base, planId: computePlanId(base as unknown as PlanIdInput) } as unknown as GamePlanV1
  }

  function payloadFor(child: GamePlanV1, provenanceOverrides: Record<string, unknown> = {}): string {
    const childUnits = [...planUnitIndex(child).keys()]
    const units = childUnits.map((path) => ({ path, from: "novel" as const }))
    // 真正的两父贡献：opening 取自 A、intent 取自 B（内容必须与父代逐字节一致）
    const aUnits = planUnitIndex(parentA.plan)
    const bUnits = planUnitIndex(parentB.plan)
    const childUnits2 = planUnitIndex(child)
    const novelPath = [...childUnits2.keys()].find((path) =>
      aUnits.get(path) !== childUnits2.get(path) && bUnits.get(path) !== childUnits2.get(path)) ?? "rule:45"
    const units2 = units.map((unit) => {
      if (unit.path === "opening" && aUnits.has("opening")) return { path: "opening", from: "parentA" as const }
      if (unit.path === "intent:pressure" && bUnits.has("intent:pressure")) return { path: "intent:pressure", from: "parentB" as const }
      return unit
    })
    return json({
      schema: V3_CROSSOVER_RESULT_SCHEMA,
      thoughtSummary: TH,
      plan: child,
      provenance: {
        units: units2,
        improvements: [{
          // 改进必须落在"与两个父代都不同"的单元上（否则会被判为复制不算改进）
          path: novelPath,
          rationale: "parentA 的 R1 满能率 0.62 高于 parentB 的 0.41，但 parentB 意图覆盖率 0.78 更高",
          expectedEffect: "intent_cover_r1 上升且 r1_full_energy 不下降",
        }],
        ...provenanceOverrides,
      },
    })
  }

  it("probTools NE：系统提示词与首轮反馈都带通用概率检查点，不含卡组/卡号提示", async () => {
    const llm = scriptedLlm(["{}", payloadFor(mixedChild())])
    const operators = createV3PopulationOperators({
      config: makeConfig({ arm: "v3-me-tool-prob" }),
      llm,
      toolArm: true,
      sandbox: {
        tools: ["dry_run_opening", "calc_dice_feasibility", "calc_draw_feasibility", "calc_opp_hold_prob"],
        pools: [
          { pool: "rule", tools: ["dry_run_opening"], maxCalls: 2 },
          { pool: "prob", tools: ["calc_dice_feasibility", "calc_draw_feasibility", "calc_opp_hold_prob"], maxCalls: 2, allowPreDraft: true },
        ],
        run: async () => { throw new Error("本用例不应执行工具") },
      },
    })
    await operators.crossoverRaw({ parentA, parentB })
    for (const text of [llm.seen[0]!.system, llm.seen[1]!.user]) {
      expect(text).toContain("## Probability checkpoint (prob-tool arm only)")
      expect(text).toContain("probCalls <= 2")
      expect(text).toContain("calc_opp_hold_prob")
      expect(text).toContain("注意，每一个事件的概率都可能会被庞大的状态空间稀释")
      expect(text).not.toMatch(/333002|211041|331401|331402/)
      expect(text).not.toContain("route_compare")
    }
  })

  it("telemetry NE：独立配额与审计计数，不消耗 ruleCOR 修错预算", async () => {
    const llm = scriptedLlm([
      JSON.stringify({ action: "sandbox", tool: "query_temporal_aliasing", branchId: "general:global:45" }),
      payloadFor(mixedChild()),
    ])
    const operators = createV3PopulationOperators({
      config: makeConfig({ arm: "v3-me-tool", telemetryTool: true }),
      llm,
      toolArm: true,
      sandbox: {
        tools: ["dry_run_opening", "query_temporal_aliasing"],
        pools: [
          { pool: "rule", tools: ["dry_run_opening"], maxCalls: 2 },
          { pool: "telemetry", tools: ["query_temporal_aliasing"], maxCalls: 2, allowPreDraft: true },
        ],
        run: async (input) => ({
          text: "delta_p=0.2; sample_games=8/8",
          audit: {
            seq: 1, turn: input.turn ?? 0, tool: "query_temporal_aliasing", pool: "telemetry", scenario: "alias",
            steps: [], accepted: true, code: null, requestedSteps: 0, reportedSteps: 0,
            firstFailureIndex: null, detailRedacted: null, draftDigest: null, wallMs: 1,
          },
        }),
      },
    })
    const result = await operators.crossoverRaw({ parentA, parentB })
    expect(result.counts).toMatchObject({ attempts: 2, repairs: 0, sandboxCalls: 1, telemetryCalls: 1 })
    expect(result.audits[0]).toMatchObject({ pool: "telemetry", tool: "query_temporal_aliasing" })
    expect(llm.seen[0]!.system).toContain("## E_r telemetry")
    expect(llm.seen[0]!.system).toContain("Tier 0")
    expect(llm.seen[1]!.user).toContain("delta_p=0.2")
  })

  it("两父真贡献 + novel 改进 ⇒ 落盘 artifact 且被生产 loader 接受", async () => {
    const outDir = await makeOutDir()
    // 让 child 同时含 A 的 opening 与 B 的 intent:pressure 单元（其余 novel）
    const child = mixedChild()
    const llm = scriptedLlm([payloadFor(child)])
    const operators = createV3PopulationOperators({ config: makeConfig(), llm, prompts: PROMPTS, ownCardFaces: "CARD FACES" })
    const artifact = await operators.crossover({
      generation: 2,
      neRound: 1,
      parents: [parentA, parentB],
      outDir,
      summariesByParent: { [parentA.planId]: "胜率 0.55；r1_full_energy 0.62", [parentB.planId]: "胜率 0.51；intent_cover_r1 0.78" },
    })
    expect(artifact.mechanism).toBe("crossover")
    expect(artifact.dir.startsWith(outDir)).toBe(true)
    expect(existsSync(artifact.portfolio)).toBe(true)
    expect(artifact.behaviorId).toMatch(/^[0-9a-f]{64}$/)
    expect(artifact.summary).toMatch(/crossover\(parentA000001 × parentB000001\)/)
    const manifest = JSON.parse(await readFile(artifact.portfolio, "utf-8")) as { version: string; generalPlan: string; singles: unknown[] }
    expect(manifest.version).toBe("PlanPortfolioV1")
    expect(manifest.generalPlan).toBe(`plans/general.g2-ne1.json`)
    expect(manifest.singles).toEqual([])
  })

  it("只改 reason ⇒ 拒（剥掉 reason 后仍与父代相同）", async () => {
    const outDir = await makeOutDir()
    // child 与 parentA 结构完全一致，只是 reason 文字不同
    const child = makeGeneral({ intentId: "setup", rulePriority: 50, reason: "换个说法而已" })
    const payload = json({
      schema: V3_CROSSOVER_RESULT_SCHEMA,
      thoughtSummary: TH,
      plan: child,
      provenance: {
        units: [{ path: "opening", from: "parentA" }],
        improvements: [{ path: "intent:setup", rationale: "理由写得很长很长很长", expectedEffect: "无" }],
      },
    })
    const llm = scriptedLlm([payload, payload, payload])
    const operators = createV3PopulationOperators({ config: makeConfig(), llm, prompts: PROMPTS, ownCardFaces: "CARD FACES", repairs: 2 })
    const error = await operators
      .crossover({
        generation: 1,
        neRound: 1,
        parents: [parentA, parentB],
        outDir,
        summariesByParent: { [parentA.planId]: "A 读数", [parentB.planId]: "B 读数" },
      })
      .catch((thrown: unknown) => thrown)
    expect(error).toBeInstanceOf(V3OperatorError)
    expect((error as V3OperatorError).code).toBe("static-check-failed")
    expect((error as V3OperatorError).issues.join("\n")).toMatch(/只改措辞|reason/)
  })

  it("provenance 造假（声明 parentA 但内容不同）⇒ 拒", async () => {
    const outDir = await makeOutDir()
    const child = mixedChild()
    const units = [...planUnitIndex(child).keys()].map((path) => ({ path, from: "parentA" as const }))
    const payload = json({
      schema: V3_CROSSOVER_RESULT_SCHEMA,
      thoughtSummary: TH,
      plan: child,
      provenance: { units, improvements: [{ path: "rule:70", rationale: "理由足够长足够长", expectedEffect: "x" }] },
    })
    const operators = createV3PopulationOperators({
      config: makeConfig(), llm: scriptedLlm([payload, payload, payload]), prompts: PROMPTS, ownCardFaces: "CARD FACES", repairs: 1,
    })
    const error = await operators
      .crossover({ generation: 1, neRound: 1, parents: [parentA, parentB], outDir, summariesByParent: { [parentA.planId]: "A", [parentB.planId]: "B" } })
      .catch((thrown: unknown) => thrown)
    expect((error as V3OperatorError).issues.join("\n")).toMatch(/来源造假|内容与该父代|没有这个单元/)
  })

  it("缺读数摘要 ⇒ missing-readings（不做盲杂交）", async () => {
    const outDir = await makeOutDir()
    const operators = createV3PopulationOperators({ config: makeConfig(), llm: scriptedLlm(["{}"]), prompts: PROMPTS, ownCardFaces: "CARD FACES" })
    const error = await operators
      .crossover({ generation: 1, neRound: 1, parents: [parentA, parentB], outDir })
      .catch((thrown: unknown) => thrown)
    expect((error as V3OperatorError).code).toBe("missing-readings")
  })

  it("父代不是恰好 2 个 ⇒ 拒", async () => {
    const outDir = await makeOutDir()
    const operators = createV3PopulationOperators({ config: makeConfig(), llm: scriptedLlm(["{}"]), prompts: PROMPTS, ownCardFaces: "CARD FACES" })
    const error = await operators
      .crossover({ generation: 1, neRound: 1, parents: [parentA], outDir, summariesByParent: { [parentA.planId]: "A" } })
      .catch((thrown: unknown) => thrown)
    expect((error as V3OperatorError).code).toBe("invalid-input")
  })

  it("证据目录不进提示词（只进摘要）", async () => {
    const outDir = await makeOutDir()
    const child = mixedChild()
    const llm = scriptedLlm([payloadFor(child)])
    const evidenceSummary = async ({ trainingDirs }: { planId: string; trainingDirs: readonly string[] }) =>
      `从 ${trainingDirs.length} 个目录折出的摘要：胜率 0.55`
    const withPort = createV3PopulationOperators({ config: makeConfig(), llm, prompts: PROMPTS, ownCardFaces: "CARD FACES", evidenceSummary })
    await withPort.crossover({
      generation: 2,
      neRound: 1,
      parents: [parentA, parentB],
      outDir,
      trainingDirsByParent: {
        [parentA.planId]: ["/evidence/E2/a-run"],
        [parentB.planId]: ["/evidence/E2/b-run"],
      },
    })
    const sent = llm.seen[0]!.user
    expect(sent).toContain("胜率 0.55")
    expect(sent).not.toContain("/evidence/E2")
    expect(sent).not.toContain("trainingDirs")
  })
})

// ── ME1：MetaInsight 禁树 ─────────────────────────────────────────────────

const GOOD_INSIGHT: V3MetaInsight = {
  schema: V3_META_INSIGHT_SCHEMA,
  convergence: "steady-improvement",
  strongComponents: ["intent:setup 的 3 骰开战技在 4 个候选里都被保留"],
  blindSpots: ["所有候选都没处理对手 R1 提前 declareEnd 的分支"],
  directions: [{ id: "D1", name: "按手牌劈开局", rationale: "两个强候选开局单元几乎相同，说明已收敛", changes: ["重写 opening.chooseActive"] }],
  publicSummary: "当前处于稳步改进但已在单一开局轴上收敛：".padEnd(140, "说明"),
}

describe("metaInsight（只读诊断、禁树、公开设计说明）", () => {
  it("严格 MetaInsight ⇒ 通过并落 sidecar", async () => {
    const outDir = await makeOutDir()
    const llm = scriptedLlm([json(GOOD_INSIGHT)])
    const operators = createV3PopulationOperators({ config: makeConfig(), llm, prompts: PROMPTS, ownCardFaces: "CARD FACES" })
    const result = await operators.metaInsight({ generation: 3, history: "TH/F/ERR/h* 压缩历史", outDir })
    expect(result.convergence).toBe("steady-improvement")
    expect(result.insight.directions.map((direction) => direction.id)).toEqual(["D1"])
    expect(existsSync(result.path)).toBe(true)
    expect(result.path.endsWith("meta-insight.g3.json")).toBe(true)
    const written = JSON.parse(await readFile(result.path, "utf-8")) as { generation: number; convergence: string }
    expect(written.generation).toBe(3)
  })

  it("输出里出现树键（任意深度）⇒ 拒（禁树）", () => {
    const withTree = { ...GOOD_INSIGHT, directions: [{ ...GOOD_INSIGHT.directions[0]!, changes: ["把 opening 改成 {chooseActive:[]}"] }] }
    // 只改字符串不触发；真正的树键在对象里才触发
    const treeInside = { ...GOOD_INSIGHT, extra: { nested: { intents: [] } } }
    expect(metaInsightIssues(withTree as unknown)).toEqual(expect.not.arrayContaining([expect.stringMatching(/只诊断、不写树/)]))
    expect(metaInsightIssues(treeInside).join("\n")).toMatch(/只诊断、不写树/)
  })

  it("顶层出现 plan/rules ⇒ 拒；枚举外状态 ⇒ 拒", () => {
    expect(metaInsightIssues({ ...GOOD_INSIGHT, rules: [] }).join("\n")).toMatch(/未知键|只诊断/)
    expect(metaInsightIssues({ ...GOOD_INSIGHT, convergence: "converged" }).join("\n")).toMatch(/convergence 必须是/)
  })

  it("COR=2 修错：首轮写树、次轮合格 ⇒ attempts=2", async () => {
    const outDir = await makeOutDir()
    const first = json({ ...GOOD_INSIGHT, intents: [] })
    const llm = scriptedLlm([first, json(GOOD_INSIGHT)])
    const operators = createV3PopulationOperators({ config: makeConfig(), llm, prompts: PROMPTS, ownCardFaces: "CARD FACES" })
    const result = await operators.metaInsight({ generation: 1, history: "H", outDir })
    expect(result.attempts).toBe(2)
    expect(llm.seen[1]!.user).toMatch(/只诊断、不写树/)
  })
})

// ── ME2：metaInject ──────────────────────────────────────────────────────

describe("metaInject（insight + 己方卡面 + h*；禁 trainingDirs）", () => {
  function mappingPayload(plans: GamePlanV1[]): string {
    return json({
      schema: V3_INSIGHT_MAPPING_SCHEMA,
      variants: plans.map((plan, index) => ({
        fromInsight: ["D1"],
        variantNote: `按手牌劈开局的结构改动（变体 ${index + 1}）`,
        thoughtSummary: TH,
        plan,
      })),
    })
  }

  it("1 棵新架构 ⇒ 落盘 artifact", async () => {
    const outDir = await makeOutDir()
    const plan = makeGeneral({ intentId: "mapped" })
    const operators = createV3PopulationOperators({
      config: makeConfig(), llm: scriptedLlm([mappingPayload([plan])]), prompts: PROMPTS, ownCardFaces: "己方完整卡面",
    })
    const artifacts = await operators.metaInject({ generation: 4, insight: GOOD_INSIGHT, best: null, count: 1, outDir })
    expect(artifacts).toHaveLength(1)
    expect(artifacts[0]!.mechanism).toBe("insight-mapping")
    expect(existsSync(artifacts[0]!.portfolio)).toBe(true)
  })

  it("2 棵不同架构 ⇒ 两个 artifact，behaviorId 不同", async () => {
    const outDir = await makeOutDir()
    const a = makeGeneral({ intentId: "mapped-a" })
    const b = makeGeneral({ intentId: "mapped-b", rulePriority: 80 })
    const operators = createV3PopulationOperators({
      config: makeConfig(), llm: scriptedLlm([mappingPayload([a, b])]), prompts: PROMPTS, ownCardFaces: "己方完整卡面",
    })
    const artifacts = await operators.metaInject({ generation: 4, insight: GOOD_INSIGHT, best: null, count: 2, outDir })
    expect(artifacts).toHaveLength(2)
    expect(new Set(artifacts.map((artifact) => artifact.behaviorId)).size).toBe(2)
  })

  it("禁止 trainingDirs ⇒ invalid-input", async () => {
    const outDir = await makeOutDir()
    const operators = createV3PopulationOperators({
      config: makeConfig(), llm: scriptedLlm([mappingPayload([makeGeneral()])]), prompts: PROMPTS, ownCardFaces: "卡面",
    })
    const error = await operators
      .metaInject({ generation: 1, insight: GOOD_INSIGHT, best: null, count: 1, outDir, trainingDirs: ["/evidence"] } as never)
      .catch((thrown: unknown) => thrown)
    expect((error as V3OperatorError).code).toBe("invalid-input")
    expect((error as V3OperatorError).message).toMatch(/不接受 trainingDirs/)
  })

  it("legacy mesh（nodes/edges）⇒ 拒", async () => {
    const outDir = await makeOutDir()
    const plan = { ...makeGeneral(), nodes: [], edges: [] }
    const operators = createV3PopulationOperators({
      config: makeConfig(), llm: scriptedLlm([mappingPayload([plan])]), prompts: PROMPTS, ownCardFaces: "卡面", repairs: 1,
    })
    const error = await operators
      .metaInject({ generation: 1, insight: GOOD_INSIGHT, best: null, count: 1, outDir })
      .catch((thrown: unknown) => thrown)
    expect((error as V3OperatorError).issues.join("\n")).toMatch(/legacy mesh/)
  })

  it("两棵剥掉 reason 后相同 ⇒ 拒", async () => {
    const outDir = await makeOutDir()
    const a = makeGeneral({ intentId: "same" })
    const b = makeGeneral({ intentId: "same", reason: "换个说法" })
    expect(semanticPlanOf(a)).toBe(semanticPlanOf(b))
    const operators = createV3PopulationOperators({
      config: makeConfig(), llm: scriptedLlm([mappingPayload([a, b])]), prompts: PROMPTS, ownCardFaces: "卡面", repairs: 1,
    })
    const error = await operators
      .metaInject({ generation: 1, insight: GOOD_INSIGHT, best: null, count: 2, outDir })
      .catch((thrown: unknown) => thrown)
    expect((error as V3OperatorError).issues.join("\n")).toMatch(/必须是不同架构/)
  })

  it("缺己方卡面 ⇒ 拒（ME2 的三样输入缺一不可）", async () => {
    const outDir = await makeOutDir()
    const operators = createV3PopulationOperators({ config: makeConfig(), llm: scriptedLlm(["{}"]), prompts: PROMPTS })
    const error = await operators
      .metaInject({ generation: 1, insight: GOOD_INSIGHT, best: null, count: 1, outDir })
      .catch((thrown: unknown) => thrown)
    expect((error as V3OperatorError).code).toBe("invalid-input")
    expect((error as V3OperatorError).message).toMatch(/己方完整卡面/)
  })
})

describe("ME2 JSON 完整性与失败请求旁档", () => {
  it("finishReason=length 的残缺 JSON 明确报截断，usage 与缓存分拆保留", async () => {
    const llm: V3OperatorLlmPort = async () => ({
      content: '{"schema":"v3-insight-mapping/1","variants":[',
      finishReason: "length",
      model: "fixture-model",
      usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130, prompt_cache_hit_tokens: 75, prompt_cache_miss_tokens: 25 },
    })
    const operators = createV3PopulationOperators({ config: makeConfig(), llm, prompts: PROMPTS, ownCardFaces: "卡面", repairs: 0 })
    const error = await operators.insightMappingRaw({ insight: GOOD_INSIGHT, ownCardFaces: "卡面", hStar: null }).catch((thrown: unknown) => thrown)
    expect(error).toBeInstanceOf(V3OperatorError)
    expect((error as V3OperatorError).code).toBe("invalid-json")
    expect((error as V3OperatorError).message).toMatch(/输出被截断|finishReason=length/)
    expect((error as V3OperatorError).transcript).toHaveLength(1)
    const outDir = await makeOutDir()
    expect(await persistV3OperatorFailureTranscript(outDir, error)).toBe(true)
    const record = JSON.parse((await readFile(join(outDir, "operator.transcript.jsonl"), "utf8")).trim())
    expect(record).toMatchObject({ turn: 1, command: "insightMapping", finishReason: "length", model: "fixture-model" })
    expect(record.usage).toMatchObject({ prompt_cache_hit_tokens: 75, prompt_cache_miss_tokens: 25 })
  })

  it("finishReason=stop 的普通语法错误不称为截断", async () => {
    const llm: V3OperatorLlmPort = async () => ({ content: "{bad", finishReason: "stop", usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })
    const operators = createV3PopulationOperators({ config: makeConfig(), llm, prompts: PROMPTS, ownCardFaces: "卡面", repairs: 0 })
    const error = await operators.insightMappingRaw({ insight: GOOD_INSIGHT, ownCardFaces: "卡面", hStar: null }).catch((thrown: unknown) => thrown)
    expect((error as V3OperatorError).code).toBe("invalid-json")
    expect((error as V3OperatorError).message).toContain("finishReason=stop")
    expect((error as V3OperatorError).message).not.toContain("输出被截断")
  })
})

describe("拼接多 JSON 容错与单 JSON 提醒（P0-D）", () => {
  const parentA = { planId: "parentA000001", plan: makeGeneral({ intentId: "setup", rulePriority: 50 }) }
  const parentB = { planId: "parentB000001", plan: makeGeneral({ intentId: "pressure", rulePriority: 70, extraRule: true }) }

  function mixedReply(): string {
    const base = {
      ...(parentB.plan as unknown as Record<string, unknown>),
      rules: [
        {
          priority: 45,
          when: [{ field: "round", op: ">=", value: 2 }],
          then: { action_case: "declareEnd" },
          reason: "novel：两父都没有的 R2 收尾闸",
        },
      ],
    }
    const child = { ...base, planId: computePlanId(base as unknown as PlanIdInput) } as unknown as GamePlanV1
    const aUnits = planUnitIndex(parentA.plan)
    const bUnits = planUnitIndex(parentB.plan)
    const cUnits = planUnitIndex(child)
    const novelPath = [...cUnits.keys()].find((path) =>
      aUnits.get(path) !== cUnits.get(path) && bUnits.get(path) !== cUnits.get(path)) ?? "rule:45"
    const units = [...cUnits.keys()].map((path) => {
      if (path === "opening" && aUnits.has("opening")) return { path, from: "parentA" as const }
      if (path === "intent:pressure" && bUnits.has("intent:pressure")) return { path, from: "parentB" as const }
      return { path, from: "novel" as const }
    })
    return json({
      schema: V3_CROSSOVER_RESULT_SCHEMA,
      thoughtSummary: TH,
      plan: child,
      provenance: {
        units,
        improvements: [{
          path: novelPath,
          rationale: "parentA 的 R1 满能率 0.62 高于 parentB 的 0.41，但 parentB 意图覆盖率 0.78 更高",
          expectedEffect: "intent_cover_r1 上升且 r1_full_energy 不下降",
        }],
      },
    })
  }

  it("splitConcatenatedJsonObjects：识别双工具与工具+终稿拼接，正确跳过字符串内括号与转义，拒绝非拼接/截断/数组", () => {
    const twoTools = splitConcatenatedJsonObjects(
      '{"action":"sandbox","tool":"calc_dice_feasibility","note":"{} \\"quote\\""}\n{"action":"sandbox","tool":"calc_draw_feasibility"}',
    )
    expect(twoTools).toHaveLength(2)
    expect(twoTools![0]).toMatchObject({ action: "sandbox", tool: "calc_dice_feasibility" })
    expect(twoTools![1]).toMatchObject({ action: "sandbox", tool: "calc_draw_feasibility" })

    const toolAndSchema = splitConcatenatedJsonObjects(
      '{"action":"sandbox","tool":"calc_draw_feasibility"}{"schema":"v3-crossover/1","plan":{}}',
    )
    expect(toolAndSchema).toHaveLength(2)
    expect(toolAndSchema![1]).toMatchObject({ schema: "v3-crossover/1" })

    expect(splitConcatenatedJsonObjects("not-json")).toBeNull()
    expect(splitConcatenatedJsonObjects("{bad")).toBeNull()
    expect(splitConcatenatedJsonObjects('{"only":1}')).toBeNull()
    expect(splitConcatenatedJsonObjects('{"a":1}{"b":2} trailing')).toBeNull()
    expect(splitConcatenatedJsonObjects('[1,2]{"a":1}')).toBeNull()
    expect(splitConcatenatedJsonObjects('{"a":1}[1,2]')).toBeNull()
    expect(splitConcatenatedJsonObjects('{"a":1}{"b":')).toBeNull()
  })

  it("crossoverRaw：prob-tool 臂遇 {sandbox}{sandbox} 时仅执行第 1 个工具并回注提醒，次轮正常收口", async () => {
    const promptsSeen: string[] = []
    const toolCalls: string[] = []
    let turn = 0
    const llm: V3OperatorLlmPort = async (req) => {
      turn += 1
      promptsSeen.push(req.user)
      if (turn === 1) {
        return {
          content: '{"action":"sandbox","tool":"calc_dice_feasibility","diceCount":8,"rerolls":1,"requirements":[{"kind":"aligned","count":3}],"maxTunings":2}{"action":"sandbox","tool":"calc_draw_feasibility","groups":[{"name":"g","defIds":[322012],"need":1}],"combine":"allOf","openingDraw":5,"mulligan":true,"extraDraws":0}',
          finishReason: "stop",
        }
      }
      return { content: mixedReply(), finishReason: "stop" }
    }
    const ops = createV3PopulationOperators({
      config: makeConfig({ arm: "v3-me-tool-prob" }),
      llm,
      prompts: PROMPTS,
      ownCardFaces: "卡面",
      repairs: 1,
      toolArm: true,
      sandbox: {
        tools: ["dry_run_opening", "calc_dice_feasibility", "calc_draw_feasibility"],
        pools: [
          { pool: "rule", tools: ["dry_run_opening"], maxCalls: 2 },
          { pool: "prob", tools: ["calc_dice_feasibility", "calc_draw_feasibility"], maxCalls: 2, allowPreDraft: true },
        ],
        run: async (req) => {
          toolCalls.push(String(req.command.tool))
          return { text: "ok:prob=0.5" }
        },
      },
    })
    const res = await ops.crossoverRaw({ parentA, parentB })
    expect(toolCalls).toEqual(["calc_dice_feasibility"])
    expect(promptsSeen[1]).toContain("2 个拼接 JSON 对象")
    expect(promptsSeen[1]).toContain("ok:prob=0.5")
    expect(res.counts.sandboxCalls).toBe(1)
    expect(res.counts.attempts).toBe(2)
  })

  it("crossoverRaw：prob-tool 臂遇 {sandbox}{schema} 时优先执行工具并忽略过早终稿，次轮正常收口", async () => {
    const promptsSeen: string[] = []
    const toolCalls: string[] = []
    const reply = mixedReply()
    let turn = 0
    const llm: V3OperatorLlmPort = async (req) => {
      turn += 1
      promptsSeen.push(req.user)
      if (turn === 1) {
        return {
          content: `{"action":"sandbox","tool":"calc_draw_feasibility","groups":[{"name":"g","defIds":[322012],"need":1}],"combine":"allOf","openingDraw":5,"mulligan":true,"extraDraws":0}${reply}`,
          finishReason: "stop",
        }
      }
      return { content: reply, finishReason: "stop" }
    }
    const ops = createV3PopulationOperators({
      config: makeConfig({ arm: "v3-me-tool-prob" }),
      llm,
      prompts: PROMPTS,
      ownCardFaces: "卡面",
      repairs: 1,
      toolArm: true,
      sandbox: {
        tools: ["dry_run_opening", "calc_draw_feasibility"],
        pools: [
          { pool: "rule", tools: ["dry_run_opening"], maxCalls: 2 },
          { pool: "prob", tools: ["calc_draw_feasibility"], maxCalls: 2, allowPreDraft: true },
        ],
        run: async (req) => {
          toolCalls.push(String(req.command.tool))
          return { text: "ok:draw=0.7" }
        },
      },
    })
    const res = await ops.crossoverRaw({ parentA, parentB })
    expect(toolCalls).toEqual(["calc_draw_feasibility"])
    expect(promptsSeen[1]).toContain("仅处理了第 1 个工具请求")
    expect(res.counts.sandboxCalls).toBe(1)
    expect(res.counts.attempts).toBe(2)
  })

  it("非沙盒拼接 JSON（{planA}{planB}）：有修复预算时进 COR 重试；repairs=0 时抛 invalid-json", async () => {
    const reply = mixedReply()
    let turn = 0
    const promptsSeen: string[] = []
    const opsRetry = createV3PopulationOperators({
      config: makeConfig(),
      prompts: PROMPTS,
      ownCardFaces: "卡面",
      repairs: 1,
      llm: async (req) => {
        turn += 1
        promptsSeen.push(req.user)
        return { content: turn === 1 ? `${reply}${reply}` : reply, finishReason: "stop" }
      },
    })
    const okRes = await opsRetry.crossoverRaw({ parentA, parentB })
    expect(okRes.counts.attempts).toBe(2)
    expect(okRes.counts.repairs).toBe(1)
    expect(promptsSeen[1]).toContain("2 个拼接 JSON 对象")

    const opsNoRetry = createV3PopulationOperators({
      config: makeConfig(),
      prompts: PROMPTS,
      ownCardFaces: "卡面",
      repairs: 0,
      llm: async () => ({ content: `${reply}${reply}`, finishReason: "stop" }),
    })
    const err = await opsNoRetry.crossoverRaw({ parentA, parentB }).catch((thrown: unknown) => thrown)
    expect(err).toBeInstanceOf(V3OperatorError)
    expect((err as V3OperatorError).code).toBe("invalid-json")
    expect((err as V3OperatorError).message).toContain("拼接 JSON 对象")
  })
})

// ── 沙盒：Mental 无模拟 ───────────────────────────────────────────────────

// ── 沙盒：Mental 无模拟（旧行为逐字不变） ─────────────────────────────────

describe("沙盒扩展点（Mental 臂无模拟）", () => {
  it("Mental 臂请求 simulate ⇒ 拒绝理由点名本臂无模拟，且不产生沙盒调用", async () => {
    const llm = scriptedLlm([json({ action: "simulate", tool: "dry_run_opening", opening: [] })])
    const operators = createV3PopulationOperators({ config: makeConfig(), llm, prompts: PROMPTS, ownCardFaces: "卡面", repairs: 1 })
    const error = await operators
      .insightMappingRaw({ insight: GOOD_INSIGHT, ownCardFaces: "卡面", hStar: null })
      .catch((thrown: unknown) => thrown)
    expect((error as V3OperatorError).code).toBe("static-check-failed")
    expect((error as V3OperatorError).issues.join("\n")).toMatch(/没有沙盒|Mental/)
  })

  it("Mental 臂给了端口也不生效（toolArm=false ⇒ 仍然拒）", async () => {
    let calls = 0
    const operators = createV3PopulationOperators({
      config: makeConfig(),
      llm: scriptedLlm([json({ action: "sandbox", tool: "dry_run_opening", opening: [] })]),
      prompts: PROMPTS,
      ownCardFaces: "卡面",
      repairs: 1,
      sandbox: { tools: ["dry_run_opening", "simulate_line"], run: async () => { calls += 1; return { ok: true, text: "x" } } },
    })
    const error = await operators
      .insightMappingRaw({ insight: GOOD_INSIGHT, ownCardFaces: "卡面", hStar: null })
      .catch((thrown: unknown) => thrown)
    expect(calls).toBe(0)
    expect((error as V3OperatorError).issues.join("\n")).toMatch(/没有沙盒|Mental/)
  })

  it("Mental 臂成本不变：总调用次数 = 1 + repairs", async () => {
    const bad = json({ ...GOOD_INSIGHT, intents: [] })
    const llm = scriptedLlm([bad, bad, bad, bad, bad, bad])
    const operators = createV3PopulationOperators({ config: makeConfig(), llm, prompts: PROMPTS, ownCardFaces: "卡面", repairs: 2 })
    await operators.metaInsight({ generation: 1, history: "H", outDir: await makeOutDir() }).catch(() => null)
    expect(llm.seen.length).toBe(3)
  })
})

// ── 沙盒：Tool 臂原生执行 ────────────────────────────────────────────────

describe("沙盒扩展点（Tool 臂原生执行 dry_run_opening / simulate_line）", () => {
  function toolOperators(options: {
    replies: readonly string[]
    run?: (input: { command: { tool: string }, draft: unknown }) => Promise<{ ok: boolean, text: string }>
    repairs?: number
  }) {
    const seen: { tool: string, draft: unknown }[] = []
    const operators = createV3PopulationOperators({
      config: makeConfig(),
      llm: scriptedLlm(options.replies),
      prompts: PROMPTS,
      ownCardFaces: "卡面",
      toolArm: true,
      ...(options.repairs !== undefined ? { repairs: options.repairs } : {}),
      sandbox: {
        tools: ["dry_run_opening", "simulate_line"],
        run: async (input) => {
          seen.push({ tool: input.command.tool, draft: input.draft })
          return options.run === undefined ? { ok: true, text: "沙盒读数：R1 三骰开战技可执行" } : options.run(input)
        },
      },
    })
    return { operators, seen }
  }

  it("Tool 臂 sandbox 命令 ⇒ 原生执行并把公开结果回注，计数 +1", async () => {
    const plan = makeGeneral({ intentId: "from-sandbox" })
    const { operators, seen } = toolOperators({
      replies: [
        json({ action: "sandbox", tool: "dry_run_opening", opening: [{ action_case: "useSkill" }], ownHand: [1], ownDice: [8], rounds: 1 }),
        json({ schema: V3_INSIGHT_MAPPING_SCHEMA, variants: [{ fromInsight: ["D1"], variantNote: "按手牌劈开局的结构改动", thoughtSummary: TH, plan }] }),
      ],
    })
    const result = await operators.insightMappingRaw({ insight: GOOD_INSIGHT, ownCardFaces: "卡面", hStar: null })
    expect(seen).toHaveLength(1)
    expect(seen[0]!.tool).toBe("dry_run_opening")
    expect(result.variants).toHaveLength(1)
    expect(result.counts.sandboxCalls).toBe(1)
    expect(result.counts.sandboxRefused).toBe(0)
  })

  it("Tool 臂把沙盒结果回注给模型（同一轮内可见）", async () => {
    const plan = makeGeneral({ intentId: "after-sandbox" })
    const replies = [
      json({ action: "sandbox", tool: "simulate_line", line: [{ action_case: "declareEnd" }], ownHand: [1], ownDice: [8] }),
      json({ schema: V3_INSIGHT_MAPPING_SCHEMA, variants: [{ fromInsight: ["D1"], variantNote: "按手牌劈开局的结构改动", thoughtSummary: TH, plan }] }),
    ]
    const seen: string[] = []
    let index = 0
    const llm = (async (request: { user: string }) => {
      seen.push(request.user)
      const content = replies[Math.min(index, replies.length - 1)]!
      index += 1
      return { content }
    }) as unknown as V3OperatorLlmPort
    const operators = createV3PopulationOperators({
      config: makeConfig(),
      llm,
      prompts: PROMPTS,
      ownCardFaces: "卡面",
      toolArm: true,
      sandbox: { tools: ["dry_run_opening", "simulate_line"], run: async () => ({ ok: false, text: "第 0 步不通过（unaffordable）" }) },
    })
    await operators.insightMappingRaw({ insight: GOOD_INSIGHT, ownCardFaces: "卡面", hStar: null })
    expect(seen[1]).toContain("沙盒结果")
    expect(seen[1]).toContain("unaffordable")
  })

  it("试跑与静态修错共用 COR=2：合计额外机会不超过 2（不拆成 2 静态 + 2 工具）", async () => {
    const plan = makeGeneral({ intentId: "budget" })
    const sandboxCall = json({ action: "sandbox", tool: "dry_run_opening", opening: [{ action_case: "declareEnd" }], ownHand: [1], ownDice: [8] })
    const badStatic = json({ schema: V3_INSIGHT_MAPPING_SCHEMA })
    const good = json({ schema: V3_INSIGHT_MAPPING_SCHEMA, variants: [{ fromInsight: ["D1"], variantNote: "按手牌劈开局的结构改动", thoughtSummary: TH, plan }] })
    const llm = scriptedLlm([badStatic, sandboxCall, sandboxCall, good])
    const operators = createV3PopulationOperators({
      config: makeConfig(),
      llm,
      prompts: PROMPTS,
      ownCardFaces: "卡面",
      toolArm: true,
      repairs: 2,
      sandbox: { tools: ["dry_run_opening", "simulate_line"], run: async () => ({ text: "读数" }) },
    })
    const error = await operators
      .insightMappingRaw({ insight: GOOD_INSIGHT, ownCardFaces: "卡面", hStar: null })
      .catch((thrown: unknown) => thrown)
    // 1 次首发 + 2 次额外机会 = 3 次；第 4 份 good 永远走不到（预算已封死）
    expect(llm.seen.length).toBe(3)
    expect((error as V3OperatorError).code).toBe("static-check-failed")
    expect((error as V3OperatorError).issues.join("|")).toMatch(/[\s\S]*/)
  })

  it("COR=0 时连一次试跑都没有（额外机会总数为 0）", async () => {
    let calls = 0
    const operators = createV3PopulationOperators({
      config: makeConfig(),
      llm: scriptedLlm([json({ action: "sandbox", tool: "dry_run_opening", opening: [{ action_case: "declareEnd" }], ownHand: [1], ownDice: [8] })]),
      prompts: PROMPTS,
      ownCardFaces: "卡面",
      toolArm: true,
      repairs: 0,
      sandbox: { tools: ["dry_run_opening", "simulate_line"], run: async () => { calls += 1; return { text: "x" } } },
    })
    await operators
      .insightMappingRaw({ insight: GOOD_INSIGHT, ownCardFaces: "卡面", hStar: null })
      .catch(() => null)
    expect(calls).toBe(0)
  })

  it("双产物：一棵的试跑不吃掉另一棵的 COR", async () => {
    const good = makeGeneral({ intentId: "good-tree" })
    const bad = { ...makeGeneral({ intentId: "bad-tree" }), nodes: [], edges: [] }
    const sandboxCall = json({ action: "sandbox", tool: "dry_run_opening", opening: [{ action_case: "declareEnd" }], ownHand: [1], ownDice: [8] })
    const first = json({
      schema: V3_INSIGHT_MAPPING_SCHEMA,
      variants: [
        { fromInsight: ["D1"], variantNote: "按手牌劈开局的结构改动（好）", thoughtSummary: TH, plan: good },
        { fromInsight: ["D1"], variantNote: "按手牌劈开局的结构改动（坏）", thoughtSummary: TH, plan: bad },
      ],
    })
    const repaired = json({
      schema: V3_INSIGHT_MAPPING_SCHEMA,
      variants: [
        { fromInsight: ["D1"], variantNote: "按手牌劈开局的结构改动（好）", thoughtSummary: TH, plan: good },
        { fromInsight: ["D1"], variantNote: "按手牌劈开局的结构改动（修好）", thoughtSummary: TH, plan: makeGeneral({ intentId: "fixed-tree" }) },
      ],
    })
    // 先花掉两次试跑（各扣一棵的 1 次），再各修一次 ⇒ 仍在上界内
    const llm = scriptedLlm([sandboxCall, sandboxCall, first, repaired])
    const operators = createV3PopulationOperators({
      config: makeConfig(),
      llm,
      prompts: PROMPTS,
      ownCardFaces: "卡面",
      toolArm: true,
      repairs: 2,
      sandbox: { tools: ["dry_run_opening", "simulate_line"], run: async () => ({ text: "读数" }) },
    })
    const result = await operators.insightMappingRaw({ insight: GOOD_INSIGHT, ownCardFaces: "卡面", hStar: null, count: 2 })
    expect(result.variants).toHaveLength(2)
    expect(result.counts.sandboxCalls).toBe(2)
    expect(result.counts.attempts).toBe(4)
    // 不变量 1：每棵的额外机会不超过自己的 COR=2
    expect(result.counts.repairsByCandidate.every((value) => value <= 2)).toBe(true)
    // 不变量 2：合计不超过 1+2+2 的额外机会上界（3 = 2 试跑 + 1 静态修错）
    expect(result.counts.repairs).toBe(3)
    // 不变量 3：两棵都被记到过（连续试跑轮转计费，不是全压在候选 0 上）
    expect(result.counts.repairsByCandidate[0]).toBeGreaterThan(0)
    expect(result.counts.repairsByCandidate[1]).toBeGreaterThan(0)
  })

  it("Tool 臂工具名不在白名单 ⇒ 拒且不执行", async () => {
    let calls = 0
    const operators = createV3PopulationOperators({
      config: makeConfig(),
      llm: scriptedLlm([json({ action: "sandbox", tool: "run_game", opening: [] })]),
      prompts: PROMPTS,
      ownCardFaces: "卡面",
      toolArm: true,
      repairs: 0,
      sandbox: { tools: ["dry_run_opening"], run: async () => { calls += 1; return { ok: true, text: "x" } } },
    })
    const error = await operators
      .insightMappingRaw({ insight: GOOD_INSIGHT, ownCardFaces: "卡面", hStar: null })
      .catch((thrown: unknown) => thrown)
    expect(calls).toBe(0)
    expect((error as V3OperatorError).issues.join("\n")).toMatch(/官方工具|未被本端口注册/)
  })

  it("Tool 臂 crossover 也能试跑（draft = parentA）", async () => {
    const parentA = { planId: "parentA000001", plan: makeGeneral({ intentId: "setup" }) }
    const parentB = { planId: "parentB000001", plan: makeGeneral({ intentId: "pressure", rulePriority: 70 }) }
    const seenDrafts: unknown[] = []
    const replySandbox = json({ action: "sandbox", tool: "dry_run_opening", opening: [{ action_case: "declareEnd" }], ownHand: [1], ownDice: [8] })
    const operators = createV3PopulationOperators({
      config: makeConfig(),
      llm: scriptedLlm([replySandbox, json({ schema: V3_CROSSOVER_RESULT_SCHEMA, thoughtSummary: TH, plan: makeGeneral({ intentId: "x" }), provenance: { units: [], improvements: [] } })]),
      prompts: PROMPTS,
      ownCardFaces: "卡面",
      toolArm: true,
      repairs: 2,
      sandbox: {
        tools: ["dry_run_opening", "simulate_line"],
        run: async (input) => { seenDrafts.push(input.draft); return { text: "读数" } },
      },
    })
    await operators.crossoverRaw({ parentA, parentB }).catch(() => null)
    expect(seenDrafts).toHaveLength(1)
    expect(seenDrafts[0]).toBe(parentA.plan)
  })
})

// ── ME1：Tool 臂也不许用沙盒 / 不许送工具提示 ──────────────────────────────

describe("ME1（Tool 臂同样只读诊断）", () => {
  it("Tool 臂的 ME1 拒绝沙盒请求（结构上不给端口）", async () => {
    let calls = 0
    const operators = createV3PopulationOperators({
      config: makeConfig(),
      llm: scriptedLlm([json({ action: "sandbox", tool: "dry_run_opening", opening: [{ action_case: "declareEnd" }], ownHand: [1], ownDice: [8] })]),
      prompts: PROMPTS,
      ownCardFaces: "卡面",
      toolArm: true,
      repairs: 0,
      sandbox: { tools: ["dry_run_opening", "simulate_line"], run: async () => { calls += 1; return { ok: true, text: "x" } } },
    })
    const error = await operators.metaInsightRaw({ compressedHistory: "压缩历史" }).catch((thrown: unknown) => thrown)
    expect(calls).toBe(0)
    expect((error as V3OperatorError).issues.join("\n")).toMatch(/只读诊断|沙盒/)
  })

  it("ME1 的 user 消息只有压缩历史（不含卡面 / 树 / 工具提示）", async () => {
    const seen: string[] = []
    const llm = (async (request: { user: string }) => {
      seen.push(request.user)
      return { content: json(GOOD_INSIGHT) }
    }) as unknown as V3OperatorLlmPort
    const operators = createV3PopulationOperators({
      config: makeConfig(), llm, prompts: PROMPTS, ownCardFaces: "己方完整卡面：雷神/班尼特", toolArm: true,
      sandbox: { tools: ["dry_run_opening"], run: async () => ({ ok: true, text: "x" }) },
    })
    await operators.metaInsight({ generation: 1, history: "只有压缩历史 TH/F/ERR/h*", outDir: await makeOutDir() })
    expect(seen[0]).toContain("只有压缩历史")
    expect(seen[0]).not.toContain("卡面")
    expect(seen[0]).not.toContain("dry_run_opening")
    expect(seen[0]).not.toContain("opening")
  })
})

// ── TH 词数与其它纯判据 ───────────────────────────────────────────────────

describe("TH（公开设计说明 200–300 词）与 General 层判据", () => {
  it("词数口径委托 measureWordsOf：ASCII 词 + CJK÷2.65（模型侧与验证侧同源）", () => {
    expect(thinkingHistoryWordCount("alpha beta gamma")).toBe(3)
    // 6 个汉字 ÷ 2.65 ≈ 2.26（该实现返回未取整值，判据只做区间比较）
    expect(thinkingHistoryWordCount("雷神开局三骰")).toBeCloseTo(2.264, 3)
  })

  it("200–300 词之间才合格", () => {
    const ok = "词".repeat(700) // 700 ÷ 2.65 ≈ 264 词（落在 200–300）
    expect(thinkingHistoryIssue(ok)).toBeNull()
    expect(thinkingHistoryIssue("太短了")).toMatch(/不在 200–300/)
    expect(thinkingHistoryIssue("词".repeat(1200))).toMatch(/不在 200–300/)
    expect(thinkingHistoryIssue("")).toMatch(/非空/)
  })

  it("General 层判据：牌组/版本/对手假设必须与臂一致", () => {
    const good = makeGeneral()
    expect(generalLayerIssues(good, { deckCode: OWN_DECK, gameVersion: GAME_VERSION })).toEqual([])
    const wrongDeck = makeGeneral()
    ;(wrongDeck as unknown as { context: { deckCode: string } }).context.deckCode = "OTHER"
    expect(generalLayerIssues(wrongDeck, { deckCode: OWN_DECK, gameVersion: GAME_VERSION }).join("\n")).toMatch(/deckCode/)
    const wrongOpponent = makeGeneral()
    ;(wrongOpponent as unknown as { context: { opponent: { kind: string } } }).context.opponent = { kind: "known_deck" }
    expect(generalLayerIssues(wrongOpponent, { deckCode: OWN_DECK, gameVersion: GAME_VERSION }).join("\n")).toMatch(/unknown_deck/)
  })

  it("缺省 LLM 端口在没配 env 时明确报错（不偷偷打外网）", async () => {
    const outDir = await makeOutDir()
    const saved = { key: process.env.OPENAI_API_KEY, url: process.env.OPENAI_BASE_URL, model: process.env.OPENAI_MODEL }
    delete process.env.OPENAI_API_KEY
    delete process.env.OPENAI_BASE_URL
    delete process.env.OPENAI_MODEL
    try {
      const operators = createV3PopulationOperators({ config: makeConfig(), prompts: PROMPTS, ownCardFaces: "卡面" })
      const error = await operators.metaInsight({ generation: 1, history: "H", outDir }).catch((thrown: unknown) => thrown)
      expect((error as V3OperatorError).code).toBe("llm-unavailable")
    } finally {
      if (saved.key !== undefined) process.env.OPENAI_API_KEY = saved.key
      if (saved.url !== undefined) process.env.OPENAI_BASE_URL = saved.url
      if (saved.model !== undefined) process.env.OPENAI_MODEL = saved.model
    }
  })
})

// ── 提示词字节：Mental 三段逐字节不变，Tool 增量只加在 crossover / ME2 ──────

describe("提示词字节（Mental 不被改动；Tool 只做追加）", () => {
  const promptDir = new URL("../prompts/", import.meta.url)

  function readPrompt(name: string): string {
    return readFileSync(fileURLToPath(new URL(`${name}.md`, promptDir)), "utf-8").replace(/\r\n/g, "\n").trim()
  }

  it("Mental 三段 = 三个 v3-me-*.md 文件本体（逐字节）", () => {
    const mental = defaultV3OperatorPrompts()
    expect(mental.crossover).toBe(readPrompt("v3-me-crossover"))
    expect(mental.metaInsight).toBe(readPrompt("v3-me-meta-insight"))
    expect(mental.insightMapping).toBe(readPrompt("v3-me-insight-mapping"))
  })

  it("Tool 臂：crossover / ME2 追加增量，ME1 一个字节都不加", () => {
    const mental = defaultV3OperatorPrompts()
    const tool = defaultV3OperatorPrompts({ toolArm: true })
    expect(tool.crossover.startsWith(mental.crossover)).toBe(true)
    expect(tool.crossover.length).toBeGreaterThan(mental.crossover.length)
    expect(tool.insightMapping.startsWith(mental.insightMapping)).toBe(true)
    expect(tool.insightMapping.length).toBeGreaterThan(mental.insightMapping.length)
    // ME1（只读诊断）不追加：Tool 臂的第一步也不许有工具提示
    expect(tool.metaInsight).toBe(mental.metaInsight)
    expect(tool.metaInsight).not.toContain("dry_run_opening")
    expect(tool.metaInsight).not.toContain("simulate_line")
  })

  it("Tool 增量里点名两个官方工具与预算/轮数边界", () => {
    const tool = defaultV3OperatorPrompts({ toolArm: true })
    for (const text of [tool.crossover, tool.insightMapping]) {
      expect(text).toContain("dry_run_opening")
      expect(text).toContain("simulate_line")
      expect(text).toContain("ownHand")
      expect(text).toContain("ownDice")
      expect(text).toMatch(/rounds/)
    }
  })

  it("Mental 与原 Tool 不含 prob 专用检查点（旧提示词逐字节兼容）", () => {
    for (const prompts of [defaultV3OperatorPrompts(), defaultV3OperatorPrompts({ toolArm: true })]) {
      expect(prompts.crossover).not.toContain("## Probability checkpoint (prob-tool arm only)")
      expect(prompts.insightMapping).not.toContain("## Probability checkpoint (prob-tool arm only)")
    }
  })

  it("telemetryTool 开启时 crossover 与 insightMapping 注入 reflexRules 说明；关闭时不含", async () => {
    const capturedOn: Array<{ system: string }> = []
    const onOps = createV3PopulationOperators({
      config: makeConfig({ arm: "v3-me-tool-prob", telemetryTool: true }),
      toolArm: true,
      ownCardFaces: "卡面",
      llm: async (req) => {
        capturedOn.push({ system: req.system })
        return { content: "{}" }
      },
    })
    await onOps.crossoverRaw({
      parentA: { planId: "a1", plan: makeGeneral({ intentId: "setup" }) },
      parentB: { planId: "b1", plan: makeGeneral({ intentId: "burst" }) },
    }).catch(() => null)
    await onOps.insightMappingRaw({
      count: 1,
      insight: { summary: "s", directions: ["d"], blindSpots: ["b"] } as unknown as V3MetaInsight,
      ownCardFaces: "卡面",
      hStar: null,
    }).catch(() => null)
    expect(capturedOn.length).toBeGreaterThanOrEqual(2)
    expect(capturedOn[0]!.system).toContain("reflexRules")
    expect(capturedOn.at(-1)!.system).toContain("reflexRules")

    const capturedOff: Array<{ system: string }> = []
    const offOps = createV3PopulationOperators({
      config: makeConfig({ arm: "v3-me-tool-prob" }),
      toolArm: true,
      ownCardFaces: "卡面",
      llm: async (req) => {
        capturedOff.push({ system: req.system })
        return { content: "{}" }
      },
    })
    await offOps.crossoverRaw({
      parentA: { planId: "a1", plan: makeGeneral({ intentId: "setup" }) },
      parentB: { planId: "b1", plan: makeGeneral({ intentId: "burst" }) },
    }).catch(() => null)
    await offOps.insightMappingRaw({
      count: 1,
      insight: { summary: "s", directions: ["d"], blindSpots: ["b"] } as unknown as V3MetaInsight,
      ownCardFaces: "卡面",
      hStar: null,
    }).catch(() => null)
    expect(capturedOff.length).toBeGreaterThanOrEqual(2)
    for (const c of capturedOff) {
      expect(c.system).not.toContain("reflexRules")
    }
  })

  it("telemetry 池存在时 crossover 注入 Tier 1 遥测检查点；无 telemetry 池时不含", async () => {
    const capturedTel: string[] = []
    const telOps = createV3PopulationOperators({
      config: makeConfig({ arm: "v3-me-tool-prob", telemetryTool: true }),
      toolArm: true,
      ownCardFaces: "卡面",
      sandbox: {
        tools: ["dry_run_opening", "simulate_line", "query_temporal_aliasing"],
        pools: [
          { pool: "rule", tools: ["dry_run_opening", "simulate_line"], maxCalls: 2 },
          { pool: "telemetry", tools: ["query_temporal_aliasing"], maxCalls: 2, allowPreDraft: true },
        ],
        run: async () => ({ text: "ok" }),
      },
      llm: async (req) => {
        capturedTel.push(req.system)
        return { content: "{}" }
      },
    })
    await telOps.crossoverRaw({
      parentA: { planId: "a1", plan: makeGeneral({ intentId: "setup" }) },
      parentB: { planId: "b1", plan: makeGeneral({ intentId: "burst" }) },
    }).catch(() => null)
    expect(capturedTel[0]).toContain("## Telemetry & branch-decoupling checkpoint (telemetry-tool arm only)")
    expect(capturedTel[0]).toContain("telemetryCalls <= 2")

    const capturedNoTel: string[] = []
    const noTelOps = createV3PopulationOperators({
      config: makeConfig({ arm: "v3-me-tool-prob" }),
      toolArm: true,
      ownCardFaces: "卡面",
      llm: async (req) => {
        capturedNoTel.push(req.system)
        return { content: "{}" }
      },
    })
    await noTelOps.crossoverRaw({
      parentA: { planId: "a1", plan: makeGeneral({ intentId: "setup" }) },
      parentB: { planId: "b1", plan: makeGeneral({ intentId: "burst" }) },
    }).catch(() => null)
    for (const s of capturedNoTel) {
      expect(s).not.toContain("## Telemetry & branch-decoupling checkpoint (telemetry-tool arm only)")
    }
  })

  it("me2Guardrails 默认关闭时提示词逐字节不变；开启时注入 ME1/ME2 时序护栏", async () => {
    const basePrompts = defaultV3OperatorPrompts()
    const capturedOff: string[] = []
    const offOps = createV3PopulationOperators({
      config: makeConfig(),
      repairs: 0,
      ownCardFaces: "卡面",
      llm: async (req) => {
        capturedOff.push(req.system)
        return { content: "{}" }
      },
    })
    await offOps.metaInsightRaw({ compressedHistory: "hist" }).catch(() => null)
    await offOps.insightMappingRaw({
      count: 1,
      insight: { summary: "s", directions: ["d"], blindSpots: ["b"] } as unknown as V3MetaInsight,
      ownCardFaces: "卡面",
      hStar: null,
    }).catch(() => null)
    expect(capturedOff[0]).toBe(basePrompts.metaInsight)
    expect(capturedOff[1]).toBe(basePrompts.insightMapping)

    const capturedOn: string[] = []
    const onOps = createV3PopulationOperators({
      config: makeConfig(),
      repairs: 0,
      ownCardFaces: "卡面",
      me2Guardrails: true,
      llm: async (req) => {
        capturedOn.push(req.system)
        return { content: "{}" }
      },
    })
    await onOps.metaInsightRaw({ compressedHistory: "hist" }).catch(() => null)
    await onOps.insightMappingRaw({
      count: 1,
      insight: { summary: "s", directions: ["d"], blindSpots: ["b"] } as unknown as V3MetaInsight,
      ownCardFaces: "卡面",
      hStar: null,
    }).catch(() => null)
    expect(capturedOn[0]).toBe(`${basePrompts.metaInsight}\n\n${V3_OPERATOR_ME1_TIMING_GUARDRAIL}`)
    expect(capturedOn[1]).toBe(`${basePrompts.insightMapping}\n\n${V3_OPERATOR_ME2_GUARDRAIL}`)
    expect(V3_OPERATOR_ME2_GUARDRAIL).toContain("Intent priority hierarchy")
    expect(V3_OPERATOR_ME2_GUARDRAIL).toContain("entry_priority")
  })

  it("me2GuardrailIssues 拦截初选 dice.*/opponent.active.* 与无进展门 post-burst energy==0", () => {
    const clean = makeGeneral({ intentId: "setup" })
    expect(me2GuardrailIssues(clean)).toEqual([])

    const badDiceOpener = {
      ...clean,
      opening: {
        ...clean.opening,
        chooseActive: [
          {
            priority: 1,
            when: [{ anyOf: [{ field: "dice.cryo", op: ">=", value: 2 }] }],
            then: { action_case: "switchActive" },
          },
        ],
      },
    }
    expect(me2GuardrailIssues(badDiceOpener)).toHaveLength(1)
    expect(me2GuardrailIssues(badDiceOpener)[0]).toContain("dice.cryo")

    const badOppOpener = {
      ...clean,
      opening: {
        ...clean.opening,
        chooseActive: [
          {
            priority: 1,
            when: [{ field: "opponent.active.hp", op: ">=", value: 7 }],
            then: { action_case: "switchActive" },
          },
        ],
      },
    }
    expect(me2GuardrailIssues(badOppOpener)).toHaveLength(1)
    expect(me2GuardrailIssues(badOppOpener)[0]).toContain("opponent.active.hp")

    const badPostBurst = {
      ...clean,
      intents: [
        {
          id: "post_burst_pivot",
          entry_priority: 100,
          entry_when: [{ field: "self.active.energy", op: "==", value: 0 }],
          rules: [{ priority: 1, when: [], then: { action_case: "useSkill" } }],
        },
      ],
    }
    expect(me2GuardrailIssues(badPostBurst)).toHaveLength(1)
    expect(me2GuardrailIssues(badPostBurst)[0]).toContain("post_burst_pivot")

    const badPostBurstOr = {
      ...clean,
      intents: [
        {
          id: "爆发后转段",
          entry_priority: 100,
          entry_when: [{ anyOf: [{ field: "self.active.energy", op: "<=", value: 0 }, { field: "round", op: ">=", value: 2 }] }],
          rules: [{ priority: 1, when: [], then: { action_case: "useSkill" } }],
        },
      ],
    }
    expect(me2GuardrailIssues(badPostBurstOr)).toHaveLength(1)

    const validPostBurstFlag = {
      ...clean,
      intents: [
        {
          id: "post_burst_pivot",
          entry_priority: 100,
          entry_when: [
            { field: "self.active.energy", op: "==", value: 0 },
            { field: "plan.flag.burst_used", op: "==", value: true },
          ],
          rules: [{ priority: 1, when: [], then: { action_case: "useSkill" } }],
        },
      ],
    }
    expect(me2GuardrailIssues(validPostBurstFlag)).toEqual([])

    const validPostBurstRound = {
      ...clean,
      intents: [
        {
          id: "after_burst",
          entry_priority: 100,
          entry_when: [
            { field: "self.active.energy", op: "==", value: 0 },
            { field: "round", op: ">=", value: 2 },
          ],
          rules: [{ priority: 1, when: [], then: { action_case: "useSkill" } }],
        },
      ],
    }
    expect(me2GuardrailIssues(validPostBurstRound)).toEqual([])
  })

  it("insightMappingRaw 在 me2Guardrails: true 时拒绝违规变体并返回修复提示", async () => {
    const hStar = makeGeneral({ intentId: "setup" })
    const badVariant = {
      ...makeGeneral({ intentId: "post_burst_pivot", rulePriority: 55 }),
      opening: {
        chooseActive: [{ priority: 1, when: [{ field: "opponent.active.hp", op: ">=", value: 7 }], then: { action_case: "switchActive" } }],
        mulligan: [],
        reroll: [],
      },
      intents: [
        {
          id: "post_burst_pivot",
          entry_priority: 100,
          entry_when: [{ field: "self.active.energy", op: "==", value: 0 }],
          rules: [{ priority: 1, when: [], then: { action_case: "useSkill" }, reason: "x" }],
        },
      ],
    }
    badVariant.planId = computePlanId(badVariant as unknown as PlanIdInput)

    const validVariant = {
      ...makeGeneral({ intentId: "post_burst_pivot", rulePriority: 55 }),
      intents: [
        {
          id: "post_burst_pivot",
          entry_priority: 100,
          entry_when: [
            { field: "self.active.energy", op: "==", value: 0 },
            { field: "round", op: ">=", value: 2 },
          ],
          rules: [{ priority: 1, when: [], then: { action_case: "useSkill" }, reason: "y" }],
        },
      ],
    }
    validVariant.planId = computePlanId(validVariant as unknown as PlanIdInput)

    const promptsSeen: string[] = []
    let call = 0
    const ops = createV3PopulationOperators({
      config: makeConfig(),
      ownCardFaces: "卡面",
      me2Guardrails: true,
      llm: async (req) => {
        promptsSeen.push(req.user)
        call += 1
        const chosen = call === 1 ? badVariant : validVariant
        return {
          content: JSON.stringify({
            schema: V3_INSIGHT_MAPPING_SCHEMA,
            variants: [
              {
                fromInsight: ["D1"],
                variantNote: "guard post_burst_pivot with round >= 2 and preserve opener defaults",
                plan: chosen,
                thoughtSummary: Array.from({ length: 220 }, (_, i) => `word${i}`).join(" "),
              },
            ],
          }),
        }
      },
    })

    const res = await ops.insightMappingRaw({
      count: 1,
      insight: {
        schema: V3_META_INSIGHT_SCHEMA,
        convergence: "stagnation",
        strongComponents: ["opening"],
        blindSpots: ["timing"],
        directions: [{ id: "D1", name: "keep defaults", rationale: "r", changes: ["guard post_burst_pivot"] }],
        publicSummary: "public summary",
      } as unknown as V3MetaInsight,
      ownCardFaces: "卡面",
      hStar: { planId: hStar.planId, plan: hStar as unknown as GamePlanV1 },
    })

    expect(call).toBe(2)
    expect(promptsSeen[1]).toContain("opponent.active.hp")
    expect(promptsSeen[1]).toContain("post_burst_pivot")
    expect(res.variants).toHaveLength(1)
  })

  it("normalizeV3PopArtifactPlan 仅在 predictions 缺失时补默认值，保留显式合法或非法值", () => {
    const base = makeGeneral({ intentId: "setup" }) as unknown as Record<string, unknown>
    const omitted = { ...base }
    delete omitted.predictions
    const backfilled = normalizeV3PopArtifactPlan(omitted as unknown as GamePlanV1)
    expect(backfilled.predictions).toEqual(DEFAULT_V3_POP_PREDICTIONS)

    const custom = { winRateEstimate: 0.72, expectedRounds: 4, confidence: 0.8, keyThreats: ["otk"] }
    const withCustom = normalizeV3PopArtifactPlan(omitted as unknown as GamePlanV1, { predictions: custom })
    expect(withCustom.predictions).toEqual(custom)

    const explicitValid = { ...base, predictions: { winRateEstimate: 0.61, expectedRounds: 6, confidence: 0.4, keyThreats: ["burn"] } }
    expect(normalizeV3PopArtifactPlan(explicitValid as unknown as GamePlanV1).predictions).toEqual(explicitValid.predictions)

    const explicitBad = { ...base, predictions: { winRateEstimate: 2 } }
    expect(normalizeV3PopArtifactPlan(explicitBad as unknown as GamePlanV1).predictions).toEqual({ winRateEstimate: 2 })
  })

  it("me2GuardrailIssues 拦截意图内无条件 declareEnd 以及 h* 对照下的 global.rules / forbid_def_ids 掏空", () => {
    const clean = makeGeneral({ intentId: "setup" })
    const uncondIntentEnd = {
      ...clean,
      intents: [
        {
          id: "post_burst_pivot",
          entry_priority: 100,
          entry_when: [{ field: "round", op: ">=", value: 2 }],
          rules: [
            { priority: 1, when: [{ field: "dice.total", op: ">=", value: 3 }], then: { action_case: "useSkill" } },
            { priority: 95, when: [], then: { action_case: "declareEnd" } },
          ],
        },
      ],
    }
    const intentIssues = me2GuardrailIssues(uncondIntentEnd)
    expect(intentIssues).toHaveLength(1)
    expect(intentIssues[0]).toContain("post_burst_pivot")
    expect(intentIssues[0]).toContain("rules[1]")

    const condIntentEnd = {
      ...clean,
      intents: [
        {
          id: "setup",
          entry_priority: 100,
          entry_when: [],
          rules: [
            { priority: 95, when: [{ field: "dice.total", op: "==", value: 0 }], then: { action_case: "declareEnd" } },
          ],
        },
      ],
    }
    expect(me2GuardrailIssues(condIntentEnd)).toEqual([])

    const protectedIds = [322009, 322008, 321011, 330002, 331401, 331402, 332004, 323001, 323004, 333003, 333004, 333008, 211041]
    const hStar = {
      ...clean,
      rules: Array.from({ length: 12 }, (_, i) => ({
        priority: i + 1,
        when: [{ field: "dice.total", op: ">=", value: 1 }],
        then: i === 10
          ? { action_case: "elementalTuning", discard: { forbid_def_ids: protectedIds, prefer: ["*"] } }
          : { action_case: "useSkill" },
      })),
    }
    const gutted = {
      ...clean,
      rules: [
        { priority: 1, when: [{ field: "dice.total", op: ">=", value: 1 }], then: { action_case: "elementalTuning", discard: { forbid_def_ids: [211041, 331402, 333008], prefer: ["*"] } } },
        { priority: 2, when: [], then: { action_case: "declareEnd" } },
      ],
    }
    const hIssues = me2GuardrailIssues(gutted, { hStar })
    expect(hIssues.some((s) => s.includes("global.rules"))).toBe(true)
    expect(hIssues.some((s) => s.includes("forbid_def_ids"))).toBe(true)

    expect(me2GuardrailIssues(hStar, { hStar })).toEqual([])
  })

  it("insightMappingRaw 在 me2Guardrails: true 时将 hStar 传入护栏校验并拒绝意图无条件 declareEnd 与掏空 forbid_def_ids", async () => {
    const protectedIds = [322009, 322008, 321011, 330002, 331401, 331402, 332004, 323001, 323004, 333003, 333004, 333008, 211041]
    const base = makeGeneral({ intentId: "setup" })
    const hStar = {
      ...base,
      rules: [
        ...base.rules,
        { priority: 46, when: [{ field: "dice.total", op: ">=", value: 3 }], then: { action_case: "elementalTuning", discard: { forbid_def_ids: protectedIds, prefer: ["*"] } }, reason: "tune" },
      ],
    }
    hStar.planId = computePlanId(hStar as unknown as PlanIdInput)

    const badVariant = {
      ...hStar,
      rules: [
        ...base.rules,
        { priority: 46, when: [{ field: "dice.total", op: ">=", value: 3 }], then: { action_case: "elementalTuning", discard: { forbid_def_ids: [211041, 331402, 333008], prefer: ["*"] } }, reason: "tune" },
      ],
      intents: [
        {
          id: "tuning_gate",
          entry_priority: 100,
          entry_when: [{ field: "dice.total", op: ">=", value: 3 }],
          rules: [{ priority: 95, when: [], then: { action_case: "declareEnd" }, reason: "trap" }],
        },
      ],
    }
    badVariant.planId = computePlanId(badVariant as unknown as PlanIdInput)

    const goodVariant = {
      ...hStar,
      intents: [
        {
          id: "tuning_gate",
          entry_priority: 100,
          entry_when: [{ field: "dice.total", op: ">=", value: 3 }],
          rules: [{ priority: 5, when: [{ field: "dice.total", op: ">=", value: 3 }], then: { action_case: "useSkill" }, reason: "ok" }],
        },
      ],
    }
    goodVariant.planId = computePlanId(goodVariant as unknown as PlanIdInput)

    const promptsSeen: string[] = []
    let call = 0
    const ops = createV3PopulationOperators({
      config: makeConfig(),
      ownCardFaces: "卡面",
      me2Guardrails: true,
      llm: async (req) => {
        promptsSeen.push(req.user)
        call += 1
        const chosen = call === 1 ? badVariant : goodVariant
        return {
          content: JSON.stringify({
            schema: V3_INSIGHT_MAPPING_SCHEMA,
            variants: [
              {
                fromInsight: ["D1"],
                variantNote: "remove intent declareEnd trap and keep forbid_def_ids",
                plan: chosen,
                thoughtSummary: Array.from({ length: 220 }, (_, i) => `word${i}`).join(" "),
              },
            ],
          }),
        }
      },
    })

    const res = await ops.insightMappingRaw({
      count: 1,
      insight: {
        schema: V3_META_INSIGHT_SCHEMA,
        convergence: "stagnation",
        strongComponents: ["opening"],
        blindSpots: ["fallthrough"],
        directions: [{ id: "D1", name: "keep invariants", rationale: "r", changes: ["fix tuning_gate"] }],
        publicSummary: "public summary",
      } as unknown as V3MetaInsight,
      ownCardFaces: "卡面",
      hStar: { planId: hStar.planId, plan: hStar as unknown as GamePlanV1 },
    })

    expect(call).toBe(2)
    expect(promptsSeen[1]).toContain("unconditional declareEnd inside intent")
    expect(promptsSeen[1]).toContain("forbid_def_ids retains 3/13")
    expect(res.variants).toHaveLength(1)
  })

  it("normalizeV3PopArtifactPlan 仅在 fallback 缺失时补默认值，保留显式合法或非法值", () => {
    const base = makeGeneral({ intentId: "setup" }) as unknown as Record<string, unknown>
    const omitted = { ...base }
    delete omitted.fallback
    expect(normalizeV3PopArtifactPlan(omitted as unknown as GamePlanV1).fallback).toEqual(DEFAULT_V3_POP_FALLBACK)

    const custom = { policy: "declare_end" as const }
    expect(normalizeV3PopArtifactPlan(omitted as unknown as GamePlanV1, { fallback: custom }).fallback).toEqual(custom)

    const explicitValid = { ...base, fallback: { policy: "baseline" } }
    expect(normalizeV3PopArtifactPlan(explicitValid as unknown as GamePlanV1).fallback).toEqual({ policy: "baseline" })

    const explicitBad = { ...base, fallback: { policy: "invalid_mode" } }
    expect(normalizeV3PopArtifactPlan(explicitBad as unknown as GamePlanV1).fallback).toEqual({ policy: "invalid_mode" })
  })

  it("operatorPlanValidationIssues 拦截非法 intent kind、未知字段与非法 predictions.keyThreats", () => {
    const cfg = makeConfig({ gameVersion: "v4.0.0" })
    const valid = { ...makeGeneral({ intentId: "setup" }), context: { gameVersion: "v4.0.0", deckCode: OWN_DECK, opponent: { kind: "unknown_deck" } } }
    expect(operatorPlanValidationIssues(valid, cfg)).toEqual([])

    const badKind = {
      ...valid,
      intents: [{ id: "setup", kind: "defense", entry_priority: 100, entry_when: [], rules: [{ priority: 1, when: [], then: { action_case: "useSkill" }, reason: "x" }] }],
    }
    expect(operatorPlanValidationIssues(badKind, cfg).some((s) => s.includes("unknown intent kind"))).toBe(true)

    const badField = {
      ...valid,
      rules: [{ priority: 10, when: [{ field: "self.actionsThisRound", op: ">=", value: 1 }], then: { action_case: "declareEnd" }, reason: "x" }],
    }
    expect(operatorPlanValidationIssues(badField, cfg).some((s) => s.includes("unknown field"))).toBe(true)

    const badPred = {
      ...valid,
      predictions: { winRateEstimate: 0.5, expectedRounds: 5, confidence: 0.5, keyThreats: "not-an-array" },
    }
    expect(operatorPlanValidationIssues(badPred, cfg).some((s) => s.includes("predictions.keyThreats"))).toBe(true)
  })

  it("insightMappingRaw 在 strictPlanValidation: true 时于 COR 内拒绝非法 intent kind 并修复", async () => {
    const cfg = makeConfig({ gameVersion: "v4.0.0" })
    const hStar = {
      ...makeGeneral({ intentId: "setup" }),
      context: { gameVersion: "v4.0.0", deckCode: OWN_DECK, opponent: { kind: "unknown_deck" } },
    }
    hStar.planId = computePlanId(hStar as unknown as PlanIdInput)

    const badVariant = {
      ...hStar,
      intents: [{ id: "guard", kind: "defense", entry_priority: 100, entry_when: [], rules: [{ priority: 1, when: [], then: { action_case: "useSkill" }, reason: "x" }] }],
    }
    badVariant.planId = computePlanId(badVariant as unknown as PlanIdInput)

    const goodVariant = {
      ...hStar,
      intents: [{ id: "guard", kind: "survive", entry_priority: 100, entry_when: [], rules: [{ priority: 1, when: [], then: { action_case: "useSkill" }, reason: "x" }] }],
    }
    goodVariant.planId = computePlanId(goodVariant as unknown as PlanIdInput)

    const promptsSeen: string[] = []
    let call = 0
    const ops = createV3PopulationOperators({
      config: cfg,
      ownCardFaces: "卡面",
      strictPlanValidation: true,
      llm: async (req) => {
        promptsSeen.push(req.user)
        call += 1
        return {
          content: JSON.stringify({
            schema: V3_INSIGHT_MAPPING_SCHEMA,
            variants: [{
              fromInsight: ["D1"],
              variantNote: "fix intent kind enum from defense to survive",
              plan: call === 1 ? badVariant : goodVariant,
              thoughtSummary: Array.from({ length: 220 }, (_, i) => `word${i}`).join(" "),
            }],
          }),
        }
      },
    })

    const res = await ops.insightMappingRaw({
      count: 1,
      insight: {
        schema: V3_META_INSIGHT_SCHEMA,
        convergence: "stagnation",
        strongComponents: ["opening"],
        blindSpots: ["validation"],
        directions: [{ id: "D1", name: "valid kind", rationale: "r", changes: ["use survive kind"] }],
        publicSummary: "public summary",
      } as unknown as V3MetaInsight,
      ownCardFaces: "卡面",
      hStar: { planId: hStar.planId, plan: hStar as unknown as GamePlanV1 },
    })

    expect(call).toBe(2)
    expect(promptsSeen[1]).toContain("unknown intent kind")
    expect(res.variants).toHaveLength(1)
  })

  it("V3_OPERATOR_STRICT_SCHEMA_HINT 仅在 strictPlanValidation: true 时注入 crossover 与 insightMapping", async () => {
    const cfg = makeConfig({ gameVersion: "v4.0.0" })
    const hStar = {
      ...makeGeneral({ intentId: "setup" }),
      context: { gameVersion: "v4.0.0", deckCode: OWN_DECK, opponent: { kind: "unknown_deck" } },
    }
    hStar.planId = computePlanId(hStar as unknown as PlanIdInput)
    const parentB = {
      ...makeGeneral({ intentId: "pressure", rulePriority: 70, extraRule: true }),
      context: { gameVersion: "v4.0.0", deckCode: OWN_DECK, opponent: { kind: "unknown_deck" } },
    }
    parentB.planId = computePlanId(parentB as unknown as PlanIdInput)
    const insight = {
      schema: V3_META_INSIGHT_SCHEMA,
      convergence: "stagnation",
      strongComponents: ["opening"],
      blindSpots: ["validation"],
      directions: [{ id: "D1", name: "valid kind", rationale: "r", changes: ["keep enum valid"] }],
      publicSummary: "public summary",
    } as unknown as V3MetaInsight

    const crossOff: string[] = []
    const mapOff: string[] = []
    const opsOff = createV3PopulationOperators({
      config: cfg,
      prompts: PROMPTS,
      ownCardFaces: "卡面",
      repairs: 0,
      llm: async (req) => {
        if (req.system.startsWith(PROMPTS.crossover)) crossOff.push(req.system)
        else mapOff.push(req.system)
        return { content: "not-json" }
      },
    })
    await expect(opsOff.crossoverRaw({
      parentA: { planId: hStar.planId, plan: hStar as unknown as GamePlanV1 },
      parentB: { planId: parentB.planId, plan: parentB as unknown as GamePlanV1 },
    })).rejects.toThrow()
    await expect(opsOff.insightMappingRaw({
      count: 1,
      insight,
      ownCardFaces: "卡面",
      hStar: { planId: hStar.planId, plan: hStar as unknown as GamePlanV1 },
    })).rejects.toThrow()
    expect(crossOff[0]).toBe(PROMPTS.crossover)
    expect(crossOff[0]).not.toContain(V3_OPERATOR_STRICT_SCHEMA_HINT)
    expect(mapOff[0]).toBe(PROMPTS.insightMapping)
    expect(mapOff[0]).not.toContain(V3_OPERATOR_STRICT_SCHEMA_HINT)

    const crossOn: string[] = []
    const mapOn: string[] = []
    const opsOn = createV3PopulationOperators({
      config: cfg,
      prompts: PROMPTS,
      ownCardFaces: "卡面",
      repairs: 0,
      strictPlanValidation: true,
      llm: async (req) => {
        if (req.system.startsWith(PROMPTS.crossover)) crossOn.push(req.system)
        else mapOn.push(req.system)
        return { content: "not-json" }
      },
    })
    await expect(opsOn.crossoverRaw({
      parentA: { planId: hStar.planId, plan: hStar as unknown as GamePlanV1 },
      parentB: { planId: parentB.planId, plan: parentB as unknown as GamePlanV1 },
    })).rejects.toThrow()
    await expect(opsOn.insightMappingRaw({
      count: 1,
      insight,
      ownCardFaces: "卡面",
      hStar: { planId: hStar.planId, plan: hStar as unknown as GamePlanV1 },
    })).rejects.toThrow()
    expect(crossOn[0]).toBe(`${PROMPTS.crossover}\n\n${V3_OPERATOR_STRICT_SCHEMA_HINT}`)
    expect(mapOn[0]).toBe(`${PROMPTS.insightMapping}\n\n${V3_OPERATOR_STRICT_SCHEMA_HINT}`)
  })

  it("me2NarrowGlobalGuard 默认关闭时提示词逐字节不变；开启时仅向 insightMapping 追加并拦截全局骨架塌缩", async () => {
    const cfg = makeConfig({ gameVersion: "v4.0.0" })
    const makeRule = (priority: number, action_case: "playCard" | "useSkill" | "declareEnd", extra?: Record<string, unknown>) => ({
      priority,
      when: [],
      then: { action_case, ...extra },
      reason: `r${priority}`,
    })
    const richRules = [
      ...Array.from({ length: 5 }, (_, i) => makeRule(10 + i, "playCard", { card_def_id: 332001 })),
      ...Array.from({ length: 5 }, (_, i) => makeRule(20 + i, "useSkill", { skill_def_id: 11042 })),
      makeRule(95, "declareEnd"),
    ]
    const hStar = {
      ...makeGeneral({ intentId: "setup" }),
      context: { gameVersion: "v4.0.0", deckCode: OWN_DECK, opponent: { kind: "unknown_deck" } },
      rules: richRules,
    }
    hStar.planId = computePlanId(hStar as unknown as PlanIdInput)
    const collapsed = {
      ...hStar,
      rules: [
        makeRule(10, "useSkill", { kills: true }),
        makeRule(95, "declareEnd"),
      ],
    }
    collapsed.planId = computePlanId(collapsed as unknown as PlanIdInput)
    // Healthy refactored variant: 4 non-trivial rules (>= ceil(10 * 0.30) = 3), keeps playCard & useSkill, omits declareEnd & switchActive.
    const healthyRefactored = {
      ...hStar,
      rules: [
        makeRule(10, "playCard", { card_def_id: 332001 }),
        makeRule(11, "playCard", { card_def_id: 332002 }),
        makeRule(20, "useSkill", { skill_def_id: 11042 }),
        makeRule(21, "useSkill", { skill_def_id: 14052 }),
      ],
    }
    healthyRefactored.planId = computePlanId(healthyRefactored as unknown as PlanIdInput)
    expect(me2NarrowGlobalBackboneIssues(collapsed, { hStar }).length).toBeGreaterThanOrEqual(1)
    expect(me2NarrowGlobalBackboneIssues(healthyRefactored, { hStar })).toEqual([])

    const insight = {
      schema: V3_META_INSIGHT_SCHEMA,
      blindSpots: ["fallthrough"],
      directions: [{ id: "D1", name: "refactor", rationale: "r", changes: ["simplify"] }],
      publicSummary: "public summary",
    } as unknown as V3MetaInsight
    const crossSeen: string[] = []
    const mapSeen: string[] = []
    let calls = 0
    const opsOn = createV3PopulationOperators({
      config: cfg,
      prompts: PROMPTS,
      ownCardFaces: "卡面",
      me2NarrowGlobalGuard: true,
      llm: async (req) => {
        if (req.system.startsWith(PROMPTS.crossover)) crossSeen.push(req.system)
        else mapSeen.push(req.system)
        calls += 1
        return {
          content: JSON.stringify({
            schema: V3_INSIGHT_MAPPING_SCHEMA,
            variants: [{
              fromInsight: ["D1"],
              variantNote: "test narrow floor",
              plan: calls === 1 ? collapsed : healthyRefactored,
              thoughtSummary: Array.from({ length: 220 }, (_, i) => `word${i}`).join(" "),
            }],
          }),
        }
      },
    })
    const res = await opsOn.insightMappingRaw({
      count: 1,
      insight,
      ownCardFaces: "卡面",
      hStar: { planId: hStar.planId, plan: hStar as unknown as GamePlanV1 },
    })
    expect(calls).toBe(2)
    expect(mapSeen[0]).toBe(`${PROMPTS.insightMapping}\n\n${V3_OPERATOR_ME2_NARROW_GLOBAL_GUARD_HINT}`)
    expect(res.variants).toHaveLength(1)

    const crossOff: string[] = []
    const opsCross = createV3PopulationOperators({
      config: cfg,
      prompts: PROMPTS,
      ownCardFaces: "卡面",
      repairs: 0,
      me2NarrowGlobalGuard: true,
      llm: async (req) => {
        crossOff.push(req.system)
        return { content: "not-json" }
      },
    })
    await expect(opsCross.crossoverRaw({
      parentA: { planId: hStar.planId, plan: hStar as unknown as GamePlanV1 },
      parentB: { planId: hStar.planId, plan: hStar as unknown as GamePlanV1 },
    })).rejects.toThrow()
    expect(crossOff[0]).toBe(PROMPTS.crossover)
    expect(crossOff[0]).not.toContain(V3_OPERATOR_ME2_NARROW_GLOBAL_GUARD_HINT)
  })

  it("semanticPlanOf 将省略 when 与显式空 when: [] 视为等价，且非空 when 保持区分", () => {
    const omitted = { priority: 95, then: { action_case: "declareEnd" }, reason: "a" }
    const explicitEmpty = { priority: 95, when: [], then: { action_case: "declareEnd" }, reason: "b" }
    const nonEmpty = { priority: 95, when: [{ field: "dice.total", op: "==", value: 0 }], then: { action_case: "declareEnd" }, reason: "a" }
    expect(semanticPlanOf(omitted)).toBe(semanticPlanOf(explicitEmpty))
    expect(semanticPlanOf(omitted)).not.toBe(semanticPlanOf(nonEmpty))
  })

  it("crossoverNarrowGlobalBackboneIssues 拦截双亲非平凡骨架健全时的塌缩子代", () => {
    const makeRule = (priority: number, action_case: "playCard" | "useSkill" | "declareEnd", extra?: Record<string, unknown>) => ({
      priority,
      when: [],
      then: { action_case, ...extra },
      reason: `r${priority}`,
    })
    const parentRules = [
      ...Array.from({ length: 5 }, (_, i) => makeRule(10 + i, "playCard", { card_def_id: 332001 })),
      ...Array.from({ length: 5 }, (_, i) => makeRule(20 + i, "useSkill", { skill_def_id: 11042 })),
      makeRule(95, "declareEnd"),
    ]
    const parentA = { ...makeGeneral({ intentId: "a" }), rules: parentRules }
    const parentB = { ...makeGeneral({ intentId: "b" }), rules: parentRules }
    const collapsedChild = {
      ...makeGeneral({ intentId: "a" }),
      rules: [makeRule(10, "useSkill", { kills: true }), makeRule(95, "declareEnd")],
    }
    const healthyChild = {
      ...makeGeneral({ intentId: "a" }),
      rules: [
        makeRule(10, "playCard", { card_def_id: 332001 }),
        makeRule(11, "playCard", { card_def_id: 332002 }),
        makeRule(20, "useSkill", { skill_def_id: 11042 }),
        makeRule(95, "declareEnd"),
      ],
    }
    expect(crossoverNarrowGlobalBackboneIssues(collapsedChild, { parentA, parentB }).length).toBeGreaterThanOrEqual(1)
    expect(crossoverNarrowGlobalBackboneIssues(healthyChild, { parentA, parentB })).toEqual([])
    const verifyIssues = verifyCrossoverPayload({
      child: {
        schema: V3_CROSSOVER_RESULT_SCHEMA,
        plan: collapsedChild,
        provenance: { units: [], improvements: [] },
        thoughtSummary: Array.from({ length: 220 }, (_, i) => `w${i}`).join(" "),
      },
      parentA: { planId: "pa", plan: parentA as unknown as GamePlanV1 },
      parentB: { planId: "pb", plan: parentB as unknown as GamePlanV1 },
    })
    expect(verifyIssues.some((s) => s.includes("crossover global.rules"))).toBe(true)
  })
})
