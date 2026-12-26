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
 * v3-population-operator-ports 的装配测试：**零外网、零真实模型调用**。
 *
 * 钉住的是"装配层"的四条纪律（判据本体在 v3-population-operators.test.ts 里）：
 * 1. 端点/凭证**只**认调用方传入的 `env`，不读 `process.env`、不回落 dotenv；
 * 2. 证据重算**按父身份、并行、分开**，进提示词的是摘要而不是目录；
 * 3. `metaInsight` 只吃已裁剪的 `modelSection`，`withheld` 永不进提示词；
 * 4. `metaInject` 只给 insight + 己方卡面 + `h*`，**不夹读数**；产物带 `plan`（机制由调度方机械提取）。
 */

import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { computePlanId, type PlanIdInput } from "../validate.js"
import type { GamePlanV1 } from "../game-plan-v1.js"
import type { V3ConfigV1 } from "./v3-config.js"
import type { LoadV3EvolutionEvidenceResult } from "./v3-evolution-loader.js"
import type { V3PopArtifact, V3PopInsight } from "./v3-population-cycle.js"
import { V4_EXPRESSION_FIXTURE, withExpressionFields } from "./v4-population-test-fixture.js"
import { behaviorIdOf } from "./v4-behavior-id.js"
import { planUnitIndex, defaultV3OperatorPrompts, buildSandboxAuditFile, landV3PopArtifact, normalizeV3PopArtifactPlan, persistV3OperatorFailureTranscript, V3_CROSSOVER_RESULT_SCHEMA, V3_META_INSIGHT_SCHEMA, V3_INSIGHT_MAPPING_SCHEMA, V3OperatorError, type V3MetaInsight, type V3OperatorLlmPort } from "./v3-population-operators.js"
import { costReadoutOf } from "../../../../scripts/ops/v3-multigen-report.js"
import { auditV3ToolArm } from "../cli/v3-claim-audit.js"
import {
  assertV3PopEvidenceIdentity,
  createV3PopulationOperatorPorts,
  metaInsightStateOfPop,
  popInsightTextOf,
  resolveV3PopEndpointOf,
  summariseV3PopEvidence,
  V3_META_INSIGHT_TO_POP_CONVERGENCE,
} from "./v3-population-operator-ports.js"

// ── 固定事实 ──────────────────────────────────────────────────────────────

const OWN_DECK = "BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB"
const OPP_A = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"
const GAME_VERSION = "v6.6.0"

function makeConfig(): V3ConfigV1 {
  return {
    schema: "plan-evolution-v3/1",
    runId: "run-ports-test",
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
  }
}

function makeGeneral(intentId: string, rulePriority = 50): GamePlanV1 {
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
    rules: [{
      priority: rulePriority,
      when: [{ field: "round", op: ">=", value: 1 }],
      then: { action_case: "declareEnd" },
      reason: "fixture 收尾",
    }],
    intents: [{
      id: intentId,
      entry_priority: 100,
      entry_when: [],
      rules: [{ priority: 5, when: [], then: { action_case: "useSkill" }, reason: "fixture 意图规则" }],
    }],
    fallback: { policy: "conservative" },
  }
  return { ...base, planId: computePlanId(base as unknown as PlanIdInput) } as unknown as GamePlanV1
}

const cleanup: string[] = []
async function makeDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "v3-pop-ports-"))
  cleanup.push(dir)
  return dir
}
afterEach(async () => {
  for (const dir of cleanup.splice(0)) await rm(dir, { recursive: true, force: true })
})

/** 落一个可被生产 loader 装载的父产物 */
async function makeParent(outDir: string, name: string, plan: GamePlanV1): Promise<V3PopArtifact> {
  const landed = await landV3PopArtifact({
    outDir,
    candidateId: name,
    mechanism: "mutation",
    plan,
    tag: "g0",
  })
  return { behaviorId: landed.behaviorId, dir: landed.dir, portfolio: landed.portfolio, plan }
}

function scriptedLlm(replies: readonly string[]): V3OperatorLlmPort & { seen: string[] } {
  const seen: string[] = []
  let index = 0
  const port = (async (request: { system: string; user: string }) => {
    seen.push(request.user)
    const content = replies[Math.min(index, replies.length - 1)]!
    index += 1
    return {
      content,
      finishReason: "stop",
      model: "fixture-model",
      usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120, prompt_cache_hit_tokens: 80, prompt_cache_miss_tokens: 20 },
    }
  }) as unknown as V3OperatorLlmPort & { seen: string[] }
  Object.assign(port, { seen })
  return port
}

const ledger = { open: async () => ledger } as never

/** 合法 TH：700 个汉字 ÷ 2.65 ≈ 264 计量词 */
const TH = "设计说明".repeat(175)

describe("paired expression operator ports (no remote transport)", () => {
  const config: V3ConfigV1 = { ...makeConfig(), arm: "v4-me-mental", runConfig: V4_EXPRESSION_FIXTURE }
  const ports = (root: string, llm: V3OperatorLlmPort, control = false) => createV3PopulationOperatorPorts({
    config: control ? makeConfig() : config, strictV3Control: control,
    workspaceRoot: root, ledger, ownCardFaces: "fixture faces", llm,
    evidenceLoader: async input => ({ records: [{ planId: input.runDirs[0]! }], report: { metrics: [] }, errors: [], poolId: "E1" }) as unknown as LoadV3EvolutionEvidenceResult,
  })
  const mapping = (plan: unknown) => JSON.stringify({ schema: V3_INSIGHT_MAPPING_SCHEMA, variants: [{ plan, fromInsight: ["D1"], variantNote: "update the plan architecture", thoughtSummary: TH }] })

  it("ME2 repairs Stage1 and Stage3 violations before landing; V3 control rejects the same plan", async () => {
    const root = await makeDir()
    const valid = withExpressionFields(makeGeneral("base"))
    const llm = scriptedLlm([
      mapping({ ...valid, onDefeatChooseActive: [{ targetDefId: -7, reason: "invalid" }] }),
      mapping({ ...valid, intents: valid.intents!.map(it => ({ ...it, phaseClass: "opening" })) }), mapping(valid),
    ])
    const args = { generation: 1, insight: INSIGHT, ownFaces: ["faces"], best: null, count: 1 as const, outDir: join(root, "v4") }
    const [result] = await ports(root, llm).metaInject(args)
    expect(llm.seen).toHaveLength(3)
    expect(llm.seen[1]).toContain("onDefeatChooseActive")
    expect(llm.seen[2]).toContain("convert")
    expect(result!.plan).toMatchObject({ intents: valid.intents, handPolicy: valid.handPolicy, opening: valid.opening, onDefeatChooseActive: valid.onDefeatChooseActive })
    expect(result!.behaviorId).toBe(behaviorIdOf([{ route: "general", plan: result!.plan }], V4_EXPRESSION_FIXTURE))
    expect(result!.behaviorId).not.toBe(behaviorIdOf([{ route: "general", plan: result!.plan }], null))
    await expect(ports(root, scriptedLlm([mapping(valid)]), true).metaInject({ ...args, outDir: join(root, "control") })).rejects.toMatchObject({ code: "static-check-failed" })
  })

  it("crossover checks V4 provenance and stage coverage before stamping the treatment identity", async () => {
    const root = await makeDir()
    const base = withExpressionFields(makeGeneral("base"))
    const parentOf = (name: string, round: number) => landV3PopArtifact({ outDir: root, candidateId: name, tag: name, mechanism: "mutation", plan: withExpressionFields(makeGeneral(name), round), identity: V4_EXPRESSION_FIXTURE })
    const a = await parentOf("a", 1), b = await parentOf("b", 2)
    const paths = [...planUnitIndex(base, true).keys()]
    const payload = { schema: V3_CROSSOVER_RESULT_SCHEMA, thoughtSummary: TH, plan: base, provenance: {
      units: paths.map(path => ({ path, from: path === "handPolicy" ? "novel" : path === "opening" ? "parentA" : "parentB" })),
      improvements: [{ path: "handPolicy", rationale: "postpone release of the retained card", expectedEffect: "later hand retention" }],
    } }
    const llm = scriptedLlm([
      JSON.stringify({ ...payload, provenance: { ...payload.provenance, units: payload.provenance.units.filter(unit => unit.path !== "handPolicy") } }),
      JSON.stringify({ ...payload, plan: { ...base, intents: base.intents!.map(it => ({ ...it, phaseClass: "opening" })) } }), JSON.stringify(payload),
    ])
    const result = await ports(root, llm).crossover({
      generation: 1, neRound: 1, parents: [a, b] as unknown as [V3PopArtifact, V3PopArtifact],
      parentTrainingDirs: [[a.plan.planId], [b.plan.planId]], outDir: join(root, "cross"),
    })
    expect(llm.seen).toHaveLength(3)
    expect(llm.seen[1]).toContain("handPolicy")
    expect(llm.seen[2]).toContain("convert")
    expect(result.plan).toMatchObject({ handPolicy: base.handPolicy, intents: base.intents, opening: base.opening })
    expect(result.behaviorId).toBe(behaviorIdOf([{ route: "general", plan: result.plan }], V4_EXPRESSION_FIXTURE))
  })

  it("only plan-writing operator prompts receive the V4 capability contract", () => {
    const legacy = defaultV3OperatorPrompts(), extended = defaultV3OperatorPrompts({ evolutionV4: true })
    expect(extended.metaInsight).toBe(legacy.metaInsight)
    for (const key of ["crossover", "insightMapping"] as const) {
      expect(extended[key]).toContain("onDefeatChooseActive")
      expect(extended[key]).toContain("phaseClass")
      expect(legacy[key]).not.toContain("phaseClass")
    }
  })
})

describe("模型候选元数据规范化", () => {
  it("缺少 planId / createdAt / author / parentPlanId 时自动补齐并通过生产 loader", async () => {
    const root = await makeDir()
    const source = makeGeneral("metadata-missing") as unknown as Record<string, unknown>
    delete source.planId
    delete source.createdAt
    delete source.author
    delete source.parentPlanId
    const landed = await landV3PopArtifact({
      outDir: root,
      candidateId: "metadata-missing",
      mechanism: "crossover",
      plan: source as unknown as GamePlanV1,
      tag: "g1",
      author: "fixture-model",
      createdAt: "2026-02-01T00:00:00.000Z",
    })
    const saved = JSON.parse(await readFile(join(landed.dir, "plans", "general.g1.json"), "utf8")) as GamePlanV1
    expect(saved.author).toBe("fixture-model")
    expect(saved.createdAt).toBe("2026-02-01T00:00:00.000Z")
    expect(saved.parentPlanId).toBeNull()
    expect(saved.planId).toMatch(/^[0-9a-f]{12}$/)
    expect(saved.planId).toBe(computePlanId(saved))
    expect(landed.plan).toMatchObject({ planId: saved.planId, author: "fixture-model", parentPlanId: null })
  })
})

// ── 端点/凭证：只认传入 env ───────────────────────────────────────────────

describe("端点/凭证解析（禁 dotenv / 禁 process.env 回落）", () => {
  it("无 provider 时必须由 env 显式给出 OPENAI_*", () => {
    expect(resolveV3PopEndpointOf({ model: "m", maxTokens: 1 }, { OPENAI_BASE_URL: "http://x", OPENAI_API_KEY: "k" }))
      .toEqual({ baseUrl: "http://x", apiKey: "k" })
    expect(() => resolveV3PopEndpointOf({ model: "m", maxTokens: 1 }, {})).toThrow(/端点\/凭证未显式给出/)
  })

  it("provider 缺映射 ⇒ 拒；映射齐备 ⇒ 用 provider 端点", () => {
    const ref = { model: "m", maxTokens: 1, provider: "scnet" }
    expect(() => resolveV3PopEndpointOf(ref, {})).toThrow(/缺映射/)
    expect(resolveV3PopEndpointOf(ref, {
      V3_PROVIDER_SCNET_BASE_URL: "http://scnet",
      V3_PROVIDER_SCNET_API_KEY_ENV: "SCNET_TOKEN",
      SCNET_TOKEN: "secret",
    })).toEqual({ baseUrl: "http://scnet", apiKey: "secret" })
  })

  it("进程内的 OPENAI_* 不被采信（env 只有来源）", async () => {
    const outDir = await makeDir()
    const saved = { url: process.env.OPENAI_BASE_URL, key: process.env.OPENAI_API_KEY }
    process.env.OPENAI_BASE_URL = "http://should-be-ignored"
    process.env.OPENAI_API_KEY = "should-be-ignored"
    try {
      const ports = createV3PopulationOperatorPorts({
        config: makeConfig(),
        workspaceRoot: outDir,
        ledger,
        ownCardFaces: "卡面",
        env: {}, // 空 env ⇒ 即使 process.env 有值也必须拒
      })
      const error = await ports
        .metaInsight({ generation: 1, history: {} as never, modelSection: "H", withheld: [], outDir })
        .catch((thrown: unknown) => thrown)
      expect((error as V3OperatorError).code).toBe("capability-refused")
      expect((error as V3OperatorError).message).toMatch(/不回落 dotenv \/ process.env/)
    } finally {
      if (saved.url === undefined) delete process.env.OPENAI_BASE_URL
      else process.env.OPENAI_BASE_URL = saved.url
      if (saved.key === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = saved.key
    }
  })
})

// ── 证据摘要与身份 ───────────────────────────────────────────────────────

describe("证据摘要（摘要而非目录；身份必须对齐）", () => {
  const records = [{ planId: "plan-x" }, { planId: "plan-x" }] as unknown as LoadV3EvolutionEvidenceResult["records"]
  const report = { metrics: [{ id: "hp_adv_r1", auc: { estimate: null }, distribution: { measuredN: 2, mean: 5.5 }, coverage: { unavailable: 0 } }] } as unknown as LoadV3EvolutionEvidenceResult["report"]

  it("摘要带池/轮/记录数与指标读数", () => {
    const text = summariseV3PopEvidence({ poolId: "E2", generation: 3, records, report })
    expect(text).toContain("round=3")
    expect(text).toContain("pool=E2")
    expect(text).toContain("records=2")
    expect(text).toContain("hp_adv_r1 mean=5.500 (n=2; unavailable=0; auc=unavailable)")
  })

  it("身份不对 ⇒ 拒（证据串父）", () => {
    expect(() => assertV3PopEvidenceIdentity({ parentLabel: "parentB", expectedPlanId: "plan-y", records }))
      .toThrow(/证据不属于它/)
    expect(() => assertV3PopEvidenceIdentity({ parentLabel: "parentA", expectedPlanId: "plan-x", records }))
      .not.toThrow()
  })
})

// ── crossover ────────────────────────────────────────────────────────────

describe("crossover 端口（2 父、并行分开、摘要进提示词）", () => {
  it("并行重算两父、摘要进提示词、产物带 plan 且可装载", async () => {
    const outDir = await makeDir()
    const parentA = await makeParent(outDir, "parent-a", makeGeneral("setup", 50))
    const parentB = await makeParent(outDir, "parent-b", makeGeneral("pressure", 70))
    const seenCalls: { dirs: readonly string[]; round: number; side: number }[] = []
    const evidenceLoader = async (input: { runDirs: readonly string[]; round: number; side: number }) => {
      seenCalls.push({ dirs: input.runDirs, round: input.round, side: input.side })
      // 两个父各自的身份：按目录前缀返回对应 planId 的记录
      // 逐局记录里的 planId = 该父 General 的 planId（loader 的 generalId），不是 behaviorId
      const planId = input.runDirs[0]!.includes("a-run") ? parentA.plan.planId! : parentB.plan.planId!
      return {
        records: [{ planId }, { planId }],
        report: { metrics: [{ id: "hp_adv_r1", auc: { estimate: 0.2 }, distribution: { measuredN: 2, mean: 0.5 }, coverage: { unavailable: 0 } }] },
        errors: [],
        poolId: "E2",
      } as unknown as LoadV3EvolutionEvidenceResult
    }
    // 子代：混合（B 的 intent + 一条 novel 规则）⇒ 两父都真贡献
    const childBase = {
      ...(makeGeneral("pressure", 45) as unknown as Record<string, unknown>),
    }
    delete childBase.context
    const child = { ...childBase, planId: computePlanId(childBase as unknown as PlanIdInput) }
    const childPlan = child as unknown as GamePlanV1
    const { planUnitIndex } = await import("./v3-population-operators.js")
    const childUnits = [...planUnitIndex(childPlan).keys()]
    const aUnits = planUnitIndex(parentA.plan)
    const bUnits = planUnitIndex(parentB.plan)
    const novelPath = childUnits.find((path) => aUnits.get(path) !== planUnitIndex(childPlan).get(path) && bUnits.get(path) !== planUnitIndex(childPlan).get(path)) ?? "rule:45"
    const payload = JSON.stringify({
      schema: "v3-crossover/1",
      thoughtSummary: TH,
      plan: child,
      provenance: {
        units: childUnits.map((path) => ({ path, from: path === "intent:pressure" ? "parentB" : path === "opening" ? "parentA" : "novel" })),
        improvements: [{ path: novelPath, rationale: "依据 parentA 的 R1 满能率 0.62 与 parentB 覆盖率 0.78", expectedEffect: "hp_adv_r1 上升" }],
      },
    })
    const llm = scriptedLlm([payload])
    const ports = createV3PopulationOperatorPorts({
      config: makeConfig(),
      workspaceRoot: outDir,
      ledger,
      ownCardFaces: "卡面",
      llm,
      evidenceLoader: evidenceLoader as never,
    })
    const artifact = await ports.crossover({
      generation: 3,
      neRound: 1,
      parents: [parentA, parentB],
      parentTrainingDirs: [["/ev/a-run"], ["/ev/b-run"]],
      outDir,
    })
    // ① 并行、分开、按代
    expect(seenCalls).toHaveLength(2)
    expect(seenCalls.map((call) => call.dirs[0]).sort()).toEqual(["/ev/a-run", "/ev/b-run"])
    expect(seenCalls.every((call) => call.round === 3 && call.side === 0)).toBe(true)
    // ② 摘要进提示词，目录不进
    const prompt = llm.seen[0]!
    expect(prompt).toContain("pool=E2")
    expect(prompt).not.toContain("/ev/a-run")
    expect(prompt).not.toContain("/ev/b-run")
    // ③ 产物形状：带 plan、无来源枚举字段
    expect(artifact.plan.version).toBe("GamePlanV2")
    expect((artifact as unknown as { mechanism?: unknown }).mechanism).toBeUndefined()
    expect(artifact.portfolio.endsWith("portfolio.g3-ne1.json")).toBe(true)
    expect(artifact.plan.context).toMatchObject({ deckCode: OWN_DECK, gameVersion: GAME_VERSION, opponent: { kind: "unknown_deck" } })
    const transcript = (await readFile(join(artifact.dir, "operator.transcript.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    expect(transcript).toHaveLength(1)
    expect(transcript[0]).toMatchObject({ turn: 1, command: "crossover", finishReason: "stop", usage: { prompt_cache_hit_tokens: 80 } })
  })

  it("父身份对不上 ⇒ 拒（不拿别人的读数杂交）", async () => {
    const outDir = await makeDir()
    const parentA = await makeParent(outDir, "parent-a", makeGeneral("setup"))
    const parentB = await makeParent(outDir, "parent-b", makeGeneral("pressure"))
    const evidenceLoader = async () => ({
      records: [{ planId: "someone-else" }],
      report: { metrics: [] },
      errors: [],
      poolId: "E1",
    }) as unknown as LoadV3EvolutionEvidenceResult
    const ports = createV3PopulationOperatorPorts({
      config: makeConfig(),
      workspaceRoot: outDir,
      ledger,
      ownCardFaces: "卡面",
      llm: scriptedLlm(["{}"]),
      evidenceLoader: evidenceLoader as never,
    })
    const error = await ports
      .crossover({
        generation: 1,
        neRound: 1,
        parents: [parentA, parentB],
        parentTrainingDirs: [["/ev/a"], ["/ev/b"]],
        outDir,
      })
      .catch((thrown: unknown) => thrown)
    expect((error as V3OperatorError).code).toBe("missing-readings")
    expect((error as V3OperatorError).message).toMatch(/证据不属于它/)
  })
})

// ── metaInsight / metaInject ─────────────────────────────────────────────

const INSIGHT_STRUCTURED: V3MetaInsight = {
  schema: V3_META_INSIGHT_SCHEMA,
  convergence: "steady-improvement",
  strongComponents: ["intent:setup 被所有候选保留"],
  blindSpots: ["没有处理对手提前 declareEnd 的分支"],
  directions: [{ id: "D1", name: "按手牌劈开局", rationale: "两个强候选开局相同说明已收敛", changes: ["重写 opening"] }],
  publicSummary: "稳步改进但开局轴已收敛".padEnd(130, "补"),
}

const INSIGHT: V3PopInsight = {
  convergence: "steady",
  insight: "稳步改进但开局轴已收敛",
  structured: INSIGHT_STRUCTURED,
} as V3PopInsight

describe("metaInsight / metaInject 端口的输入面", () => {
  it("metaInsight 只把 modelSection 交给模型，withheld 不进提示词", async () => {
    const outDir = await makeDir()
    const good: V3MetaInsight = {
      schema: V3_META_INSIGHT_SCHEMA,
      convergence: "steady-improvement",
      strongComponents: ["intent:setup 被所有候选保留"],
      blindSpots: ["没有处理对手提前 declareEnd 的分支"],
      directions: [{ id: "D1", name: "按手牌劈开局", rationale: "两个强候选开局相同说明已收敛", changes: ["重写 opening"] }],
      publicSummary: "说明".repeat(70),
    }
    const llm = scriptedLlm([JSON.stringify(good)])
    const ports = createV3PopulationOperatorPorts({
      config: makeConfig(), workspaceRoot: outDir, ledger, ownCardFaces: "卡面", llm,
    })
    const insight = await ports.metaInsight({
      generation: 2,
      history: { schema: "plan-evolution-v3-history/1", seq: 0, events: [] } as never,
      modelSection: "当代明细：候选 c1 score=0.62",
      withheld: ["evaluated(c9)：非证据池口径"],
      outDir,
    })
    expect(insight.convergence).toBe("steady")
    expect(insight.insight).toContain("D1")
    const prompt = llm.seen[0]!
    expect(prompt).toContain("候选 c1")
    expect(prompt).not.toContain("非证据池口径")
    const rows = (await readFile(join(outDir, "operator.transcript.jsonl"), "utf8")).trim().split("\n").map((line) => JSON.parse(line))
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ turn: 1, command: "metaInsight", finishReason: "stop", model: "fixture-model" })
    expect(rows[0].usage).toMatchObject({ prompt_tokens: 100, prompt_cache_hit_tokens: 80 })
  })

  it("metaInsight 四态映射双向自洽", () => {
    for (const [state, pop] of Object.entries(V3_META_INSIGHT_TO_POP_CONVERGENCE)) {
      expect(metaInsightStateOfPop(pop)).toBe(state)
    }
    expect(popInsightTextOf({
      schema: V3_META_INSIGHT_SCHEMA,
      convergence: "stagnation",
      strongComponents: ["a"],
      blindSpots: ["b"],
      directions: [{ id: "D2", name: "n", rationale: "r", changes: ["c"] }],
      publicSummary: "s",
    })).toContain("D2=n")
  })

  it("metaInject 补齐缺失 context，但不覆盖错误值；成功与失败请求都进入费用覆盖", async () => {
    const root = await makeDir()
    const successDir = join(root, "success")
    const missing = makeGeneral("context-restored") as unknown as Record<string, unknown>
    delete missing.context
    const payload = {
      schema: V3_INSIGHT_MAPPING_SCHEMA,
      variants: [{ fromInsight: ["D1"], variantNote: "把起手分支拆成两个不同结构并调整规则阈值", thoughtSummary: TH, plan: missing }],
    }
    const ports = createV3PopulationOperatorPorts({ config: makeConfig(), workspaceRoot: root, ledger, ownCardFaces: "卡面", llm: scriptedLlm([JSON.stringify(payload)]) })
    const artifacts = await ports.metaInject({ generation: 1, insight: INSIGHT, ownFaces: ["卡面"], best: null, count: 1, outDir: successDir })
    expect(artifacts[0]!.plan.context).toEqual({ deckCode: OWN_DECK, gameVersion: GAME_VERSION, opponent: { kind: "unknown_deck" } })
    expect(normalizeV3PopArtifactPlan(artifacts[0]!.plan, { context: { deckCode: "WRONG", gameVersion: GAME_VERSION, opponent: { kind: "unknown_deck" } } }).context.deckCode).toBe(OWN_DECK)

    const wrong = makeGeneral("wrong-context") as unknown as Record<string, unknown>
    wrong.context = { deckCode: "WRONG", gameVersion: GAME_VERSION, opponent: { kind: "unknown_deck" } }
    const wrongPayload = { ...payload, variants: [{ ...payload.variants[0], plan: wrong }] }
    const failedDir = join(root, "failed")
    const failedPorts = createV3PopulationOperatorPorts({ config: makeConfig(), workspaceRoot: root, ledger, ownCardFaces: "卡面", llm: scriptedLlm([JSON.stringify(wrongPayload)]) })
    const error = await failedPorts.metaInject({ generation: 1, insight: INSIGHT, ownFaces: ["卡面"], best: null, count: 1, outDir: failedDir }).catch((thrown: unknown) => thrown)
    expect(error).toBeInstanceOf(V3OperatorError)
    expect((error as V3OperatorError).code).toBe("invalid-artifact")
    expect((error as V3OperatorError).message).toContain("deckCode")
    expect((error as V3OperatorError).transcript).toHaveLength(1)
    expect(await persistV3OperatorFailureTranscript(failedDir, error)).toBe(true)

    const readout = await costReadoutOf(root, {
      config: { allowedModels: ["fixture-model"], pricing: { "fixture-model": { inputCnyPerMillionTokens: 2, cachedInputCnyPerMillionTokens: 0.04, outputCnyPerMillionTokens: 8 } } },
      totals: { callsSettled: 2, cnySpent: 0, cnyUpperBound: 0, callsModelMismatch: 0, callsModelUnverifiable: 0 },
      open: [],
    })
    expect(readout).toMatchObject({ requests: 2, ledgerSettledCalls: 2, requestCoverageComplete: true, usageComplete: true, cacheBreakdownComplete: true, cacheHitRate: 0.8 })
    expect(readout.cnyNoCacheEstimate).not.toBeNull()
    expect(readout.cnyCacheAwareEstimate).not.toBeNull()
  })

  it("metaInject 只给 insight + 卡面 + h*，不夹读数；count 不符则拒", async () => {
    const outDir = await makeDir()
    const best = await makeParent(outDir, "best", makeGeneral("best-intent"))
    const mapping = {
      schema: V3_INSIGHT_MAPPING_SCHEMA,
      variants: [{
        fromInsight: ["D1"],
        variantNote: "按手牌条件劈开局的结构改动",
        thoughtSummary: TH,
        plan: makeGeneral("injected"),
      }],
    }
    const llm = scriptedLlm([JSON.stringify(mapping)])
    const ports = createV3PopulationOperatorPorts({
      config: makeConfig(), workspaceRoot: outDir, ledger, ownCardFaces: "己方完整卡面：雷神/班尼特", llm,
    })
    const artifacts = await ports.metaInject({
      generation: 4,
      insight: INSIGHT,
      ownFaces: ["雷神", "班尼特"],
      best,
      count: 1,
      outDir,
    })
    expect(artifacts).toHaveLength(1)
    expect(artifacts[0]!.plan.version).toBe("GamePlanV2")
    const prompt = llm.seen[0]!
    expect(prompt).toContain("雷神")
    expect(prompt).toContain("班尼特")
    expect(prompt).not.toMatch(/F 读数: [^（]/) // h* 只给身份与树，不给读数
    // count 与产出数不一致 ⇒ 拒
    const ports2 = createV3PopulationOperatorPorts({
      config: makeConfig(), workspaceRoot: outDir, ledger, ownCardFaces: "卡面", llm: scriptedLlm([JSON.stringify(mapping)]), repairs: 0,
    })
    const error = await ports2
      .metaInject({ generation: 4, insight: INSIGHT, ownFaces: ["雷神"], best: null, count: 2, outDir })
      .catch((thrown: unknown) => thrown)
    expect((error as V3OperatorError).code).toBe("static-check-failed")
  })
})

// ── Tool 臂：生产工厂里的沙盒接线（strip 信封 + 白名单投影 + 结构化回注）────

describe("Tool 臂生产接线（createV3PopulationOperatorPorts）", () => {
  /** 快照（引擎契约 `V3RuleSandboxSnapshot`） */
  function snapshotOf(round: number, oppHpFirst: number, energy: number) {
    return {
      hp: [30, 30, 30],
      energy: [energy, 0, 0],
      oppHp: [oppHpFirst, 30, 30],
      oppEnergy: [0, 0, 0],
      effects: [],
      dice: [8, 8, 8, 8, 8],
      activeDefId: 2201,
      round,
    }
  }

  /** 一份符合**当前**引擎契约的沙盒报告（注入用） */
  function engineReport(overrides: Record<string, unknown> = {}) {
    return {
      tool: "dry_run_opening",
      ok: true,
      steps: [{
        index: 0,
        round: 1,
        action: "useSkill:14072",
        ok: true,
        paidDice: [8, 8, 8],
        before: snapshotOf(1, 30, 0),
        after: snapshotOf(1, 27, 1),
        ruleKey: "intent:setup:global:5",
        intentKey: "setup",
        scriptKey: null,
        thenMiss: false,
        checkpointFail: false,
      }],
      requestedSteps: 1,
      playedRounds: 1,
      ended: "steps-exhausted",
      planArm: true,
      hand: [223011, 312002],
      dice: [8, 8, 8, 8, 8, 8, 8, 8],
      characters: [2201, 1401, 2301],
      ...overrides,
    }
  }

  function toolConfig(): V3ConfigV1 {
    return { ...makeConfig(), arm: "v3-me-tool" }
  }

  function sandboxCommand(): string {
    return JSON.stringify({
      action: "sandbox",
      tool: "dry_run_opening",
      opening: [{ action_case: "useSkill", skill_type: "elemental_skill" }],
      ownHand: [223011, 312002],
      ownDice: [8, 8, 8, 8, 8, 8, 8, 8],
      rounds: 1,
    })
  }

  it("ME2：命令经协议层剥掉 action 信封，只把载荷交给引擎，并按白名单投影回注", async () => {
    const outDir = await makeDir()
    const seenInputs: { request: Record<string, unknown> }[] = []
    const mapping = JSON.stringify({
      schema: V3_INSIGHT_MAPPING_SCHEMA,
      variants: [{
        fromInsight: ["D1"],
        variantNote: "按手牌条件劈开局的结构改动",
        thoughtSummary: TH,
        plan: makeGeneral("injected"),
      }],
    })
    const llm = scriptedLlm([sandboxCommand(), mapping])
    const ports = createV3PopulationOperatorPorts({
      config: toolConfig(),
      workspaceRoot: outDir,
      ledger,
      ownCardFaces: "己方完整卡面",
      llm,
      ruleSandboxRunner: async (input) => {
        seenInputs.push({ request: input.request as unknown as Record<string, unknown> })
        return engineReport() as never
      },
    })
    // 沙盒用「当前工作稿」做影子归因 ⇒ ME2 的草稿 = h*（没有 h* 时沙盒会明确拒）
    const best = await makeParent(outDir, "best", makeGeneral("best-intent"))
    const artifacts = await ports.metaInject({
      generation: 4,
      insight: INSIGHT,
      ownFaces: ["雷神"],
      best,
      count: 1,
      outDir,
    })
    expect(artifacts).toHaveLength(1)
    // ① 信封被剥掉：进引擎的载荷里没有 action
    expect(seenInputs).toHaveLength(1)
    expect(seenInputs[0]!.request).not.toHaveProperty("action")
    expect(seenInputs[0]!.request.tool).toBe("dry_run_opening")
    expect(seenInputs[0]!.request.rounds).toBe(1)
    // ② 回注走 CLI 的结构化投影 + 格式化（不是引擎原文）
    const feedback = llm.seen[1]!
    expect(feedback).toContain("deterministic rule dry run")
    expect(feedback).toContain("Verdict:")
    expect(feedback).toContain("paid [8,8,8]")
    expect(feedback).toContain("rule=intent:setup:global:5")
    expect(feedback).toContain("intent=setup")
    // 不进提示词的内部字段
    expect(feedback).not.toContain("matchedReason")
    // ③ 修错账真的落盘
    expect(existsSync(join(artifacts[0]!.dir, "correction.json"))).toBe(true)
    const correction = JSON.parse(await readFile(join(artifacts[0]!.dir, "correction.json"), "utf-8")) as {
      sandboxCalls: number
      attempts: number
    }
    expect(correction.sandboxCalls).toBe(1)
    expect(correction.attempts).toBe(2)
  })

  it("crossover：同样经生产工厂执行沙盒（draft = parentA 装载后的 General）", async () => {
    const outDir = await makeDir()
    const parentA = await makeParent(outDir, "parent-a", makeGeneral("setup", 50))
    const parentB = await makeParent(outDir, "parent-b", makeGeneral("pressure", 70))
    const seenDrafts: unknown[] = []
    // 子代：沿用 parentA 的 opening、取 parentB 的 intent:pressure，另加一条两父都没有的
    // novel 规则（priority 45）⇒ 两父都真贡献、且有一处真改进
    const child = makeGeneral("pressure", 45)
    const { planUnitIndex } = await import("./v3-population-operators.js")
    const childUnits = [...planUnitIndex(child).keys()]
    const aUnits = planUnitIndex(parentA.plan)
    const bUnits = planUnitIndex(parentB.plan)
    const childIndex = planUnitIndex(child)
    const novelPath = childUnits.find((path) => aUnits.get(path) !== childIndex.get(path) && bUnits.get(path) !== childIndex.get(path)) ?? "rule:45"
    const crossoverPayload = JSON.stringify({
      schema: V3_CROSSOVER_RESULT_SCHEMA,
      thoughtSummary: TH,
      plan: child,
      provenance: {
        units: childUnits.map((path) => ({
          path,
          from: path === "intent:pressure" ? "parentB" : path === "opening" ? "parentA" : "novel",
        })),
        improvements: [{
          path: novelPath,
          rationale: "parentA 的 R1 满能率 0.62 高于 parentB 的 0.41，两者骰闸合并后不再互相截胡",
          expectedEffect: "hp_adv_r1 上升且 r1_full_energy 不下降",
        }],
      },
    })
    const evidenceLoader = async (input: { runDirs: readonly string[] }) => {
      const planId = input.runDirs[0]!.includes("a-run") ? parentA.plan.planId! : parentB.plan.planId!
      return {
        records: [{ planId }, { planId }],
        report: { metrics: [{ id: "hp_adv_r1", auc: { estimate: 0.2 }, distribution: { measuredN: 2, mean: 0.5 }, coverage: { unavailable: 0 } }] },
        errors: [],
        poolId: "E2",
      } as never
    }
    const llm = scriptedLlm([sandboxCommand(), crossoverPayload])
    const ports = createV3PopulationOperatorPorts({
      config: toolConfig(),
      workspaceRoot: outDir,
      ledger,
      ownCardFaces: "卡面",
      llm,
      evidenceLoader: evidenceLoader as never,
      ruleSandboxRunner: async (input) => {
        seenDrafts.push(input.draft)
        return engineReport({ tool: "simulate_line" }) as never
      },
    })
    const artifact = await ports.crossover({
      generation: 3,
      neRound: 1,
      parents: [parentA, parentB],
      parentTrainingDirs: [["/ev/a-run"], ["/ev/b-run"]],
      outDir,
    })
    expect(artifact.plan.version).toBe("GamePlanV2")
    expect(seenDrafts).toHaveLength(1)
    // draft = parentA 的真实 General 计划（不是桩）
    expect((seenDrafts[0] as { planId?: string }).planId).toBe(parentA.plan.planId)
    expect(existsSync(join(artifact.dir, "correction.json"))).toBe(true)
  })

  it("没有草稿树（best=null）⇒ 沙盒明确拒绝，不回注伪造读数", async () => {
    const outDir = await makeDir()
    let engineCalls = 0
    const mapping = JSON.stringify({
      schema: V3_INSIGHT_MAPPING_SCHEMA,
      variants: [{
        fromInsight: ["D1"],
        variantNote: "按手牌条件劈开局的结构改动",
        thoughtSummary: TH,
        plan: makeGeneral("no-draft"),
      }],
    })
    const llm = scriptedLlm([JSON.stringify({ action: "sandbox", tool: "dry_run_opening", opening: [{ action_case: "declareEnd" }], ownHand: [223011], ownDice: [8], rounds: 1 }), mapping])
    const ports = createV3PopulationOperatorPorts({
      config: toolConfig(),
      workspaceRoot: outDir,
      ledger,
      ownCardFaces: "卡面",
      llm,
      ruleSandboxRunner: async () => {
        engineCalls += 1
        return engineReport() as never
      },
    })
    const artifacts = await ports.metaInject({ generation: 1, insight: INSIGHT, ownFaces: ["雷神"], best: null, count: 1, outDir })
    expect(artifacts).toHaveLength(1)
    // 引擎侧拒（没有草稿树就没有影子归因）⇒ 没执行，且拒绝理由回了模型
    expect(engineCalls).toBe(0)
    expect(llm.seen[1]).toContain("沙盒请求被拒")
    expect(llm.seen[1]).toContain("draft")
  })

  it("crossover telemetry：E_r 查询与 push 都走已审核父代语料并留下独立计数", async () => {
    const outDir = await makeDir()
    const parentA = await makeParent(outDir, "parent-a", makeGeneral("setup", 50))
    const parentB = await makeParent(outDir, "parent-b", makeGeneral("pressure", 70))
    const child = makeGeneral("pressure", 45)
    const childUnits = [...planUnitIndex(child).keys()]
    const aUnits = planUnitIndex(parentA.plan)
    const bUnits = planUnitIndex(parentB.plan)
    const childIndex = planUnitIndex(child)
    const novelPath = childUnits.find((path) => aUnits.get(path) !== childIndex.get(path) && bUnits.get(path) !== childIndex.get(path)) ?? "rule:45"
    const payload = JSON.stringify({
      schema: V3_CROSSOVER_RESULT_SCHEMA,
      thoughtSummary: TH,
      plan: child,
      provenance: {
        units: childUnits.map((path) => ({ path, from: path === "intent:pressure" ? "parentB" : path === "opening" ? "parentA" : "novel" })),
        improvements: [{ path: novelPath, rationale: "temporal telemetry separates the two parent windows", expectedEffect: "hp_adv_r1 improves" }],
      },
    })
    const evidenceLoader = async (input: { runDirs: readonly string[] }) => {
      const planId = input.runDirs[0]!.includes("a-run") ? parentA.plan.planId! : parentB.plan.planId!
      return { records: [{ planId }], report: { metrics: [] }, errors: [], poolId: "E2" } as never
    }
    let telemetryLoads = 0
    const llm = scriptedLlm([JSON.stringify({ action: "sandbox", tool: "query_temporal_aliasing", maxChars: 80 }), payload])
    const artifact = await createV3PopulationOperatorPorts({
      config: { ...toolConfig(), telemetryTool: true, telemetryPush: true },
      workspaceRoot: outDir,
      ledger,
      ownCardFaces: "卡面",
      llm,
      evidenceLoader: evidenceLoader as never,
      telemetryGamesLoader: async () => {
        telemetryLoads += 1
        return { games: [], errors: [] }
      },
    }).crossover({
      generation: 3,
      neRound: 1,
      parents: [parentA, parentB],
      parentTrainingDirs: [["/ev/a-run"], ["/ev/b-run"]],
      outDir,
    })
    expect(telemetryLoads).toBe(2)
    expect(llm.seen[0]).toContain("# Temporal telemetry (filtered E_r summary)")
    expect(llm.seen[1]).toContain("Telemetry calls used: 1/2")
    expect(llm.seen[1]).toContain("training games=0")
    const correction = JSON.parse(await readFile(join(artifact.dir, "correction.json"), "utf8")) as { telemetryCalls: number }
    expect(correction.telemetryCalls).toBe(1)
    const audit = JSON.parse(await readFile(join(artifact.dir, "sandbox-audit.json"), "utf8")) as { records: Array<{ pool: string }> }
    expect(audit.records[0]?.pool).toBe("telemetry")
  })

  it("Mental 臂（v3-me-mental）不构造沙盒端口：请求被拒，且从不调引擎", async () => {
    const outDir = await makeDir()
    let engineCalls = 0
    const llm = scriptedLlm([sandboxCommand()])
    const ports = createV3PopulationOperatorPorts({
      config: makeConfig(), // arm = v3-me-mental
      workspaceRoot: outDir,
      ledger,
      ownCardFaces: "卡面",
      llm,
      repairs: 0,
      ruleSandboxRunner: async () => {
        engineCalls += 1
        return engineReport() as never
      },
    })
    const error = await ports
      .metaInject({ generation: 1, insight: INSIGHT, ownFaces: ["雷神"], best: null, count: 1, outDir })
      .catch((thrown: unknown) => thrown)
    expect(engineCalls).toBe(0)
    expect((error as V3OperatorError).issues.join("\n")).toMatch(/没有沙盒|Mental/)
  })

  it("ME2 单体失败时保留已通过生产 loader 的候选（matched 归档形态：intents[0].kind=tempo）", async () => {
    const outDir = await makeDir()
    const valid = makeGeneral("kept-first")
    const badBase = makeGeneral("bad-second") as GamePlanV1 & { intents?: Array<Record<string, unknown>> }
    const badKind = {
      ...badBase,
      intents: [{ ...badBase.intents![0]!, kind: "tempo" }],
    }
    const payload = JSON.stringify({
      schema: V3_INSIGHT_MAPPING_SCHEMA,
      variants: [
        { fromInsight: ["D1"], variantNote: "保留首棵合格结构", thoughtSummary: TH, plan: valid },
        { fromInsight: ["D1"], variantNote: "次棵使用非法 kind", thoughtSummary: TH, plan: badKind },
      ],
    })
    const ports = createV3PopulationOperatorPorts({
      config: makeConfig(),
      workspaceRoot: outDir,
      ledger,
      ownCardFaces: "卡面",
      llm: scriptedLlm([payload]),
      repairs: 0,
    })
    const thrown = await ports
      .metaInject({ generation: 3, insight: INSIGHT, ownFaces: ["雷神"], best: null, count: 2, outDir })
      .catch((error: unknown) => error)
    expect(thrown).toBeInstanceOf(V3OperatorError)
    const opError = thrown as V3OperatorError
    expect(opError.candidateScoped).toBe(true)
    expect(opError.partialArtifacts).toHaveLength(1)
    const kept = opError.partialArtifacts![0] as V3PopArtifact
    expect(kept.behaviorId).toBe(behaviorIdOf([{ route: "general", plan: valid }], null))
  })
})

// ── 旁档 ↔ 离线审计：用 CLI 的真实契约读算子旁档 ──────────────────────────

describe("旁档可被 auditV3ToolArm 读（不另造 schema）", () => {
  /** 造一条符合 `V3SandboxCallRecord` 的记录 */
  function callRecord(over: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
    return {
      seq: 1,
      turn: 1,
      tool: "dry_run_opening",
      scenario: "scenario-a",
      steps: [{ index: 0, ok: true, code: null }],
      accepted: true,
      code: null,
      requestedSteps: 1,
      reportedSteps: 1,
      firstFailureIndex: null,
      detailRedacted: null,
      draftDigest: "draft-1",
      wallMs: 3,
      ...over,
    }
  }

  it("生产工厂记录调用、修复证据和引擎执行耗时", async ({ onTestFinished }) => {
    let now = 0
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now)
    onTestFinished(() => clock.mockRestore())
    const outDir = await makeDir()
    const best = await makeParent(outDir, "best", makeGeneral("best-intent"))
    const mapping = JSON.stringify({
      schema: V3_INSIGHT_MAPPING_SCHEMA,
      variants: [{
        fromInsight: ["D1"],
        variantNote: "按手牌条件劈开局的结构改动",
        thoughtSummary: TH,
        plan: makeGeneral("audited"),
      }],
    })
    const sandboxCommand = JSON.stringify({
      action: "sandbox",
      tool: "dry_run_opening",
      opening: [{ action_case: "useSkill" }],
      ownHand: [223011],
      ownDice: [8, 8],
      rounds: 1,
    })
    const ports = createV3PopulationOperatorPorts({
      config: { ...makeConfig(), arm: "v3-me-tool" },
      workspaceRoot: outDir,
      ledger,
      ownCardFaces: "卡面",
      llm: scriptedLlm([sandboxCommand, mapping]),
      ruleSandboxRunner: async () => {
        await Promise.resolve()
        now += 37
        return {
          tool: "dry_run_opening",
          ok: true,
          steps: [{
            index: 0,
            round: 1,
            action: "useSkill",
            ok: true,
            paidDice: [8],
            before: { hp: [30, 30, 30], energy: [0, 0, 0], oppHp: [30, 30, 30], oppEnergy: [0, 0, 0], effects: [], dice: [8], activeDefId: 2201, round: 1 },
            after: { hp: [30, 30, 30], energy: [1, 0, 0], oppHp: [30, 30, 30], oppEnergy: [0, 0, 0], effects: [], dice: [8], activeDefId: 2201, round: 1 },
            ruleKey: null,
            intentKey: null,
            scriptKey: null,
            thenMiss: false,
            checkpointFail: false,
          }],
          requestedSteps: 1,
          playedRounds: 1,
          ended: "steps-exhausted",
          planArm: true,
          hand: [223011],
          dice: [8],
          characters: [2201, 1401, 2301],
        } as never
      },
    })
    const artifacts = await ports.metaInject({ generation: 1, insight: INSIGHT, ownFaces: ["雷神"], best, count: 1, outDir })
    const sidecarPath = join(artifacts[0]!.dir, "sandbox-audit.json")
    expect(existsSync(sidecarPath)).toBe(true)
    const sidecar = JSON.parse(await readFile(sidecarPath, "utf-8")) as {
      schema: string
      records: { scenario: string, steps: unknown[], draftDigest: string | null, accepted: boolean, wallMs: number }[]
    }
    expect(sidecar.schema).toBe("v3-sandbox-correction/1")
    expect(sidecar.records).toHaveLength(1)
    // 场景里必须含步序与手骰（不是数量），且不含草稿
    expect(sidecar.records[0]!.scenario.length).toBeGreaterThan(0)
    expect(sidecar.records[0]!.accepted).toBe(true)
    expect(sidecar.records[0]!.wallMs).toBe(37)
    expect(sidecar.records[0]!.draftDigest).not.toBeNull()
    // 离线审计能读
    const audit = auditV3ToolArm(sidecar, "tool")
    expect(audit.log.schema).toBe("v3-sandbox-correction/1")
    expect(audit.calls.available).toBe(true)
    expect(audit.calls.total).toBe(1)
    expect(audit.calls.accepted).toBe(1)
    expect(audit.calls.rejected).toBe(0)
    expect(audit.calls.byTool?.dry_run_opening).toBe(1)
    expect(audit.repairs.available).toBe(true)
  })

  it("回注显示的是**真实**预算余量（不是假的 1/2）", async () => {
    const outDir = await makeDir()
    const best = await makeParent(outDir, "best", makeGeneral("best-intent"))
    const mapping = JSON.stringify({
      schema: V3_INSIGHT_MAPPING_SCHEMA,
      variants: [{
        fromInsight: ["D1"],
        variantNote: "按手牌条件劈开局的结构改动",
        thoughtSummary: TH,
        plan: makeGeneral("budget-echo"),
      }],
    })
    const seen: string[] = []
    let index = 0
    const replies = [
      JSON.stringify({ action: "sandbox", tool: "dry_run_opening", opening: [{ action_case: "useSkill" }], ownHand: [223011], ownDice: [8], rounds: 1 }),
      mapping,
    ]
    const llm = (async (request: { user: string }) => {
      seen.push(request.user)
      const content = replies[Math.min(index, replies.length - 1)]!
      index += 1
      return { content }
    }) as unknown as V3OperatorLlmPort
    const ports = createV3PopulationOperatorPorts({
      config: { ...makeConfig(), arm: "v3-me-tool" },
      workspaceRoot: outDir,
      ledger,
      ownCardFaces: "卡面",
      llm,
      repairs: 2,
      ruleSandboxRunner: async () => ({
        tool: "dry_run_opening",
        ok: true,
        steps: [],
        requestedSteps: 1,
        playedRounds: 1,
        ended: "steps-exhausted",
        planArm: true,
        hand: [223011],
        dice: [8],
        characters: [2201, 1401, 2301],
      }) as never,
    })
    await ports.metaInject({ generation: 1, insight: INSIGHT, ownFaces: ["雷神"], best, count: 1, outDir })
    // 第一次试跑：COR 预算 2，本次用掉 1 ⇒ 回注应写 1/2 而不是固定的 1/2 假值
    expect(seen[1]).toMatch(/Sandbox calls used: 1\/2/)
  })

  it("同场景同一步先败后过且草稿确已改过 ⇒ 计一次修复", () => {
    const log = buildSandboxAuditFile([
      callRecord({ seq: 1, draftDigest: "draft-1", steps: [{ index: 1, ok: false, code: "unaffordable" }], code: "unaffordable", firstFailureIndex: 1 }) as never,
      callRecord({ seq: 2, draftDigest: "draft-2", steps: [{ index: 0, ok: true, code: null }, { index: 1, ok: true, code: null }] }) as never,
    ] as never)
    expect(log.repairEvidence.repaired).toBe(1)
    expect(log.repairEvidence.episodes[0]!.failedStepIndex).toBe(1)
    const audit = auditV3ToolArm(log as never, "tool")
    expect(audit.repairs.repaired).toBe(1)
    expect(audit.repairs.unfixed).toBe(0)
  })

  it("同稿重跑通过 ⇒ 不算修复（草稿没改）", () => {
    const log = buildSandboxAuditFile([
      callRecord({ seq: 1, draftDigest: "same", steps: [{ index: 0, ok: false, code: "unaffordable" }], firstFailureIndex: 0 }) as never,
      callRecord({ seq: 2, draftDigest: "same", steps: [{ index: 0, ok: true, code: null }] }) as never,
    ] as never)
    expect(log.repairEvidence.repaired).toBe(0)
    expect(log.repairEvidence.unresolved).toBe(1)
  })

  it("engine_limit 不作为修复起点", () => {
    const log = buildSandboxAuditFile([
      callRecord({ seq: 1, draftDigest: "d1", steps: [{ index: 0, ok: false, code: "engine_limit" }], firstFailureIndex: 0 }) as never,
      callRecord({ seq: 2, draftDigest: "d2", steps: [{ index: 0, ok: true, code: null }] }) as never,
    ] as never)
    expect(log.repairEvidence.repaired).toBe(0)
  })

  it("没有旁档 ⇒ 计数与修复都为 null（不冒充 0）", () => {
    const audit = auditV3ToolArm(undefined, "tool")
    expect(audit.log.present).toBe(false)
    expect(audit.calls.available).toBe(false)
    expect(audit.calls.total).toBeNull()
    expect(audit.repairs.available).toBe(false)
    expect(audit.repairs.repaired).toBeNull()
    expect(audit.repairs.unfixed).toBeNull()
  })

  it("Mental 臂不落旁档（无沙盒即无证据）", async () => {
    const outDir = await makeDir()
    const llm = scriptedLlm([JSON.stringify({
      schema: V3_INSIGHT_MAPPING_SCHEMA,
      variants: [{
        fromInsight: ["D1"],
        variantNote: "按手牌条件劈开局的结构改动",
        thoughtSummary: TH,
        plan: makeGeneral("mental"),
      }],
    })])
    const ports = createV3PopulationOperatorPorts({
      config: makeConfig(), // v3-me-mental
      workspaceRoot: outDir,
      ledger,
      ownCardFaces: "卡面",
      llm,
    })
    const artifacts = await ports.metaInject({ generation: 1, insight: INSIGHT, ownFaces: ["雷神"], best: null, count: 1, outDir })
    expect(existsSync(join(artifacts[0]!.dir, "sandbox-audit.json"))).toBe(false)
  })

  it("v3-me-tool-prob：支持草稿前拆池概率计算（probCalls<=2）并在系统提示词写入状态空间提醒", async () => {
    const outDir = await makeDir()
    const seenSystems: string[] = []
    const seenUsers: string[] = []
    const probCmd = JSON.stringify({
      action: "sandbox",
      tool: "calc_dice_feasibility",
      diceCount: 8,
      rerolls: 1,
      requirements: [{ kind: "aligned", count: 3 }],
    })
    const finalJson = JSON.stringify({
      schema: V3_INSIGHT_MAPPING_SCHEMA,
      variants: [{
        fromInsight: ["D1"],
        variantNote: "依据概率计算保留同色3费卡的结构变体",
        thoughtSummary: TH,
        plan: makeGeneral("prob"),
      }],
    })
    let callIdx = 0
    const replies = [probCmd, probCmd, probCmd, finalJson]
    const llm = async (req: { system: string; user: string; model: string; maxTokens: number; temperature: number; role: string }) => {
      seenSystems.push(req.system)
      seenUsers.push(req.user)
      const content = replies[Math.min(callIdx++, replies.length - 1)]!
      return { content }
    }
    const ports = createV3PopulationOperatorPorts({
      config: { ...makeConfig(), arm: "v3-me-tool-prob" },
      workspaceRoot: outDir,
      ledger,
      ownCardFaces: "卡面",
      llm,
    })
    const artifacts = await ports.metaInject({ generation: 1, insight: INSIGHT, ownFaces: ["雷神"], best: null, count: 1, outDir })
    expect(artifacts).toHaveLength(1)
    expect(seenSystems[0]).toContain("注意，每一个事件的概率都可能会被庞大的状态空间稀释")
    expect(seenSystems[0]).toContain("calc_dice_feasibility")
    expect(seenSystems[0]).toContain("## Probability checkpoint (prob-tool arm only)")
    expect(seenUsers[1]).toContain("## Probability checkpoint (prob-tool arm only)")
    expect(seenUsers[1]).toContain("Before changing opening, mulligan, tuning, or opponent-threshold gates")
    // 2 prob calls accepted, 3rd rejected, then final succeeded on 4th call!
    expect(callIdx).toBe(4)
  })

  it("v3-me-tool 与 v3-me-tool-matched：拒绝概率工具；matched 放宽规则池到 4", async () => {
    const outDir = await makeDir()
    const probCmd = JSON.stringify({
      action: "sandbox",
      tool: "calc_dice_feasibility",
      requirements: [{ kind: "aligned", count: 3 }],
    })
    const finalJson = JSON.stringify({
      schema: V3_INSIGHT_MAPPING_SCHEMA,
      variants: [{
        fromInsight: ["D1"],
        variantNote: "对照臂：按匹配预算放宽规则工具上限的结构变体",
        thoughtSummary: TH,
        plan: makeGeneral("matched"),
      }],
    })
    const users: string[] = []
    let idx = 0
    const llm = async (req: { system: string; user: string }) => {
      users.push(req.user)
      return { content: idx++ === 0 ? probCmd : finalJson }
    }
    const ports = createV3PopulationOperatorPorts({
      config: { ...makeConfig(), arm: "v3-me-tool-matched" },
      workspaceRoot: outDir,
      ledger,
      ownCardFaces: "卡面",
      llm,
    })
    const artifacts = await ports.metaInject({ generation: 1, insight: INSIGHT, ownFaces: ["雷神"], best: null, count: 1, outDir })
    expect(artifacts).toHaveLength(1)
    expect(users[1]).toContain("沙盒请求被拒")
  })

  it("strictPlanValidation 选项正确透传进 createV3PopulationOperators 并在 COR 内拦截非法 intent kind", async () => {
    const outDir = await makeDir()
    const bad = makeGeneral("bad-kind") as unknown as Record<string, unknown>
    bad.context = { gameVersion: "v4.0.0", deckCode: OWN_DECK, opponent: { kind: "unknown_deck" } }
    bad.intents = [{ id: "guard", kind: "defense", entry_priority: 100, entry_when: [], rules: [{ priority: 1, when: [], then: { action_case: "useSkill" }, reason: "x" }] }]
    const good = makeGeneral("good-kind") as unknown as Record<string, unknown>
    good.context = { gameVersion: "v4.0.0", deckCode: OWN_DECK, opponent: { kind: "unknown_deck" } }
    good.intents = [{ id: "guard", kind: "survive", entry_priority: 100, entry_when: [], rules: [{ priority: 1, when: [], then: { action_case: "useSkill" }, reason: "x" }] }]

    const seenUsers: string[] = []
    let call = 0
    const ports = createV3PopulationOperatorPorts({
      config: { ...makeConfig(), gameVersion: "v4.0.0", arm: "v3-me-mental" },
      strictPlanValidation: true,
      workspaceRoot: outDir,
      ledger,
      ownCardFaces: "卡面",
      llm: async (req) => {
        seenUsers.push(req.user)
        call += 1
        return {
          content: JSON.stringify({
            schema: V3_INSIGHT_MAPPING_SCHEMA,
            variants: [{
              fromInsight: ["D1"],
              variantNote: "repair intent kind enum via strictPlanValidation passthrough",
              thoughtSummary: TH,
              plan: call === 1 ? bad : good,
            }],
          }),
        }
      },
    })
    const artifacts = await ports.metaInject({ generation: 1, insight: INSIGHT, ownFaces: ["卡面"], best: null, count: 1, outDir })
    expect(call).toBe(2)
    expect(seenUsers[1]).toContain("unknown intent kind")
    expect(artifacts).toHaveLength(1)
  })

  it("P1-6: attributes crossover telemetry per parent, clears activeTelemetryGames on error, and resolves multi-opponent deck by opponentId", async () => {
    const outDir = await makeDir()
    const planA = makeGeneral("pa", 50)
    const planB = makeGeneral("pb", 51)
    const parentA = await makeParent(outDir, "pa", planA)
    const parentB = await makeParent(outDir, "pb", planB)
    const OPP_B = "AnDgyQkMApCw24gOCJCA6Z0OCaDQ6rMOC9Aw9rgPC9CA/rsQCyGwC7wQC7HAD8cQDPAA"
    const multiOppConfig: V3ConfigV1 = {
      ...makeConfig(),
      arm: "v3-me-tool-prob",
      telemetryTool: true,
      telemetryPush: true,
      evolutionOpponents: [{
        id: "train-group",
        opponents: [
          { id: "opp-a", deckCode: OPP_A, planPath: "train/a.plan.json", planId: "bbbbbbbbbbb1" },
          { id: "opp-b", deckCode: OPP_B, planPath: "train/b.plan.json", planId: "bbbbbbbbbbb2" },
        ],
      }],
    }
    const seenUsers: string[] = []
    let failFirstCrossover = true
    let call = 0
    const ports = createV3PopulationOperatorPorts({
      config: multiOppConfig,
      workspaceRoot: outDir,
      ledger,
      ownCardFaces: "卡面",
      telemetryGamesLoader: async ({ trainingDirs, plan }) => {
        const key = trainingDirs[0] ?? ""
        const opp = key === "dirA" ? "opp-alpha-only" : "opp-beta-only"
        const count = key === "dirA" ? 6 : 8
        const games = Array.from({ length: count }, (_, i) => ({
          gameId: `g-${key}-${i}`,
          planId: plan.planId,
          opponent: opp,
          outcome: i % 2 === 0 ? "win" as const : "loss" as const,
          steps: [{
            seq: i + 1,
            round: 1,
            phase: "action",
            matchedBranches: [{ branchId: key === "dirA" ? "ruleA:10" : "ruleB:20" }],
            firedBranchId: key === "dirA" ? "ruleA:10" : "ruleB:20",
          }],
        }))
        return { games: games as never, errors: [] }
      },
      evidenceLoader: async (input) => ({
        records: [{ planId: input.runDirs[0] === "dirA" ? planA.planId : planB.planId }],
        report: { metrics: [] },
        errors: [],
        poolId: "E1",
      }) as unknown as LoadV3EvolutionEvidenceResult,
      llm: async (req) => {
        seenUsers.push(req.user)
        call += 1
        if (call === 1 && failFirstCrossover) {
          failFirstCrossover = false
          throw new Error("boom-inside-crossover")
        }
        // On call 2, test calc_opp_hold_prob with opponentId on multi-opponent config
        if (call === 2) {
          return {
            content: JSON.stringify({
              action: "sandbox",
              tool: "calc_opp_hold_prob",
              opponentId: "opp-b",
              targets: [{ kind: "bucket", bucket: "heal" }],
            }),
          }
        }
        // On call 3, test calc_opp_hold_prob WITHOUT opponentId => unavailable_input
        if (call === 3) {
          return {
            content: JSON.stringify({
              action: "sandbox",
              tool: "calc_opp_hold_prob",
              targets: [{ kind: "bucket", bucket: "heal" }],
            }),
          }
        }
        const merged = makeGeneral("pb", 50) as unknown as {
          intents: Array<{ rules: Array<{ priority: number; when: unknown[]; reason: string }> }>
        }
        merged.intents[0]!.rules[0]!.priority = 6
        merged.intents[0]!.rules[0]!.when = [{ field: "round", op: ">=", value: 2 }]
        merged.intents[0]!.rules[0]!.reason = "combined intent rule"
        return {
          content: JSON.stringify({
            schema: V3_CROSSOVER_RESULT_SCHEMA,
            thoughtSummary: TH,
            provenance: {
              units: [
                { path: "opening", from: "parentA" },
                { path: "fallback", from: "parentB" },
                { path: "rule:50", from: "parentA" },
                { path: "intent:pb", from: "novel" },
              ],
              improvements: [{
                path: "intent:pb",
                rationale: "combine rule:50 from parentA with revised intent:pb based on E1 telemetry readings",
                expectedEffect: "improve winRate over both parents",
              }],
            },
            plan: merged,
          }),
        }
      },
    })

    // First call throws inside LLM — finally must clear activeTelemetryGames
    await expect(ports.crossover({
      generation: 1,
      neRound: 1,
      parents: [parentA, parentB],
      parentTrainingDirs: [["dirA"], ["dirB"]],
      outDir,
    })).rejects.toThrow(/boom-inside-crossover/)

    // Verify dual-parent telemetry attribution: each parent receives its own game count (6 vs 8, not lumped as 14)
    const firstUser = seenUsers[0]!
    const telemetryBlocks = firstUser.split("# Temporal telemetry (filtered E_r summary)")
    expect(telemetryBlocks).toHaveLength(3)
    expect(telemetryBlocks[1]).toContain("games=6, decisions=6")
    expect(telemetryBlocks[1]).not.toContain("games=14")
    expect(telemetryBlocks[1]).not.toContain("games=8")
    expect(telemetryBlocks[2]).toContain("games=8, decisions=8")
    expect(telemetryBlocks[2]).not.toContain("games=14")

    // Second crossover succeeds and resolves opp-b deck explicitly while rejecting omitted opponentId
    const artifact = await ports.crossover({
      generation: 1,
      neRound: 2,
      parents: [parentA, parentB],
      parentTrainingDirs: [["dirA"], ["dirB"]],
      outDir,
    })
    expect(artifact.plan).toBeDefined()
    expect(seenUsers[2]).toContain("exact-hypergeom-opp/1")
    expect(seenUsers[3]).toContain("unavailable_input")
  })
})
