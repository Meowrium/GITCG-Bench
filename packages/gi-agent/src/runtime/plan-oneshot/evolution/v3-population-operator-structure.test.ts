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
 * ME1 → ME2 的结构贯通与 TH 持久化（**严禁伪造诊断**）。
 *
 * 这组用例针对 review 指出的真实断路：
 * 1. facade 曾把 ME1 的结构整段丢掉，再自己拼一个 `D1` + 假 `blindSpots` + 假 `changes`；
 * 2. `h*` 的 planId 曾用 `behaviorId`（身份错位）；
 * 3. TH 从未写进产物，cycle 记不到 TH。
 *
 * 现在的契约：ME1 的完整 `V3MetaInsight` 原样挂在 `V3PopInsight.structured` 上带下来，
 * ME2 只做校验与透传；缺结构或结构不合法就**拒**，绝不重建。
 */

import { readFile } from "node:fs/promises"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { computePlanId, type PlanIdInput } from "../validate.js"
import type { GamePlanV1 } from "../game-plan-v1.js"
import type { V3ConfigV1 } from "./v3-config.js"
import type { LoadV3EvolutionEvidenceResult } from "./v3-evolution-loader.js"
import type { V3PopArtifact, V3PopInsight } from "./v3-population-cycle.js"
import { measureWordsOf } from "./v3-population-history.js"
import {
  createV3PopulationOperatorPorts,
  V3_META_INSIGHT_TO_POP_CONVERGENCE,
} from "./v3-population-operator-ports.js"
import {
  landV3PopArtifact,
  planUnitIndex,
  thinkingHistoryIssue,
  V3_INSIGHT_MAPPING_SCHEMA,
  V3_META_INSIGHT_SCHEMA,
  V3OperatorError,
  type V3MetaInsight,
  type V3OperatorLlmPort,
} from "./v3-population-operators.js"

// ── 固定事实 / 夹具 ─────────────────────────────────────────────────────

const OWN_DECK = "BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB"
const OPP_A = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"
const GAME_VERSION = "v6.6.0"

/** 合法 TH：700 个汉字 ÷ 2.65 ≈ 264 计量词 */
const TH = "设计说明".repeat(175)

function makeConfig(): V3ConfigV1 {
  return {
    schema: "plan-evolution-v3/1",
    runId: "run-structure-test",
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
  const dir = await mkdtemp(join(tmpdir(), "v3-pop-struct-"))
  cleanup.push(dir)
  return dir
}
afterEach(async () => {
  for (const dir of cleanup.splice(0)) await rm(dir, { recursive: true, force: true })
})

const ledger = { open: async () => ledger } as never

async function makeParent(outDir: string, name: string, plan: GamePlanV1): Promise<V3PopArtifact> {
  const landed = await landV3PopArtifact({ outDir, candidateId: name, mechanism: "mutation", plan, tag: "g0" })
  return { behaviorId: landed.behaviorId, dir: landed.dir, portfolio: landed.portfolio, plan }
}

function scriptedLlm(replies: readonly string[]): V3OperatorLlmPort & { seen: string[] } {
  const seen: string[] = []
  let index = 0
  const port = (async (request: { system: string; user: string }) => {
    seen.push(request.user)
    const content = replies[Math.min(index, replies.length - 1)]!
    index += 1
    return { content }
  }) as unknown as V3OperatorLlmPort & { seen: string[] }
  Object.assign(port, { seen })
  return port
}

/** 一份**真实** Diagnosis：两条方向 + 两条盲区，用例逐字比对 */
const STRUCTURED: V3MetaInsight = {
  schema: V3_META_INSIGHT_SCHEMA,
  convergence: "premature-convergence",
  strongComponents: ["intent:setup 在 4 个候选里都被保留", "R1 满能率 0.62 是当前最强读数"],
  blindSpots: ["没有一个候选处理对手 R1 提前 declareEnd", "R3 后的资源塌陷无人建模"],
  directions: [
    {
      id: "D1",
      name: "按手牌劈开局轴",
      rationale: "两个强候选开局单元完全相同说明已收敛",
      changes: ["重写 opening.chooseActive 为条件分支"],
    },
    {
      id: "D2",
      name: "补 R3+ 资源退出闸",
      rationale: "历史里 R3 后胜率断崖",
      changes: ["新增 phase:late 的 resource_floor 规则"],
    },
  ],
  publicSummary: "当前处于过早收敛：开局轴同质，且晚期资源无人建模。".padEnd(130, "补"),
}

function asPopInsight(structured?: V3MetaInsight): V3PopInsight {
  return {
    convergence: V3_META_INSIGHT_TO_POP_CONVERGENCE[structured?.convergence ?? "premature-convergence"],
    insight: "一行摘要",
    ...(structured === undefined ? {} : { structured }),
  } as V3PopInsight
}

// ── ME1 → ME2 贯通 ───────────────────────────────────────────────────────

describe("ME1 结构原样传给 ME2（一字不改，绝不伪造）", () => {
  it("两条 direction + 两个 blindSpot + 两条强组件逐字进入 ME2 提示词", async () => {
    const outDir = await makeDir()
    const llm = scriptedLlm([JSON.stringify({
      schema: V3_INSIGHT_MAPPING_SCHEMA,
      variants: [{
        fromInsight: ["D1", "D2"],
        variantNote: "同时落实两条方向的组合结构改动",
        thoughtSummary: TH,
        plan: makeGeneral("mapped"),
      }],
    })])
    const ports = createV3PopulationOperatorPorts({
      config: makeConfig(), workspaceRoot: outDir, ledger, ownCardFaces: "卡面", llm,
    })
    await ports.metaInject({
      generation: 5,
      insight: asPopInsight(STRUCTURED),
      ownFaces: ["雷神"],
      best: null,
      count: 1,
      outDir,
    })
    const prompt = llm.seen[0]!
    for (const spot of STRUCTURED.blindSpots) expect(prompt).toContain(spot)
    for (const direction of STRUCTURED.directions) {
      expect(prompt).toContain(direction.id)
      expect(prompt).toContain(direction.name)
      expect(prompt).toContain(direction.changes[0]!)
    }
    for (const component of STRUCTURED.strongComponents) expect(prompt).toContain(component)
  })

  it("insight 不含 structured ⇒ 拒（不重建、不补造）", async () => {
    const outDir = await makeDir()
    const ports = createV3PopulationOperatorPorts({
      config: makeConfig(), workspaceRoot: outDir, ledger, ownCardFaces: "卡面", llm: scriptedLlm(["{}"]),
    })
    const error = await ports
      .metaInject({
        generation: 5,
        insight: { convergence: "premature", insight: "只有一行" },
        ownFaces: ["雷神"],
        best: null,
        count: 1,
        outDir,
      })
      .catch((thrown: unknown) => thrown)
    expect((error as V3OperatorError).code).toBe("invalid-input")
    expect((error as V3OperatorError).message).toMatch(/拒绝伪造诊断/)
  })

  it("structured 不合法（directions 空）⇒ 拒", async () => {
    const outDir = await makeDir()
    const ports = createV3PopulationOperatorPorts({
      config: makeConfig(), workspaceRoot: outDir, ledger, ownCardFaces: "卡面", llm: scriptedLlm(["{}"]),
    })
    const error = await ports
      .metaInject({
        generation: 5,
        insight: asPopInsight({ ...STRUCTURED, directions: [] }),
        ownFaces: ["雷神"],
        best: null,
        count: 1,
        outDir,
      })
      .catch((thrown: unknown) => thrown)
    expect((error as V3OperatorError).code).toBe("invalid-input")
    expect((error as V3OperatorError).message).toMatch(/不是合法 MetaInsight/)
  })

  it("metaInsight 的返回值带回 structured 全文（方向与盲区逐一相同）", async () => {
    const outDir = await makeDir()
    const ports = createV3PopulationOperatorPorts({
      config: makeConfig(), workspaceRoot: outDir, ledger, ownCardFaces: "卡面",
      llm: scriptedLlm([JSON.stringify(STRUCTURED)]),
    })
    const insight = await ports.metaInsight({
      generation: 5, history: {} as never, modelSection: "H", withheld: [], outDir,
    })
    const carried = (insight as { structured?: V3MetaInsight }).structured
    expect(carried).toBeDefined()
    expect(carried!.directions).toEqual(STRUCTURED.directions)
    expect(carried!.blindSpots).toEqual(STRUCTURED.blindSpots)
    expect(carried!.strongComponents).toEqual(STRUCTURED.strongComponents)
  })
})

// ── TH 持久化 / h* 身份 ─────────────────────────────────────────────────

describe("TH 持久化与 h* 身份", () => {
  /** 造一份两父都真贡献的 crossover 回复 */
  function crossoverReply(parentA: V3PopArtifact, parentB: V3PopArtifact, thoughtSummary: string | undefined): string {
    const childBase = { ...(makeGeneral("pressure", 45) as unknown as Record<string, unknown>) }
    const child = { ...childBase, planId: computePlanId(childBase as unknown as PlanIdInput) }
    const childPlan = child as unknown as GamePlanV1
    const units = [...planUnitIndex(childPlan).keys()]
    const aUnits = planUnitIndex(parentA.plan)
    const bUnits = planUnitIndex(parentB.plan)
    const novel = units.find((path) =>
      aUnits.get(path) !== planUnitIndex(childPlan).get(path) && bUnits.get(path) !== planUnitIndex(childPlan).get(path)) ?? "rule:45"
    return JSON.stringify({
      schema: "v3-crossover/1",
      ...(thoughtSummary === undefined ? {} : { thoughtSummary }),
      plan: child,
      provenance: {
        units: units.map((path) => ({
          path,
          from: path === "intent:pressure" ? "parentB" : path === "opening" ? "parentA" : "novel",
        })),
        improvements: [{
          path: novel,
          rationale: "依据 parentA 满能率 0.62 与 parentB 覆盖率 0.78",
          expectedEffect: "hp_adv_r1 上升",
        }],
      },
    })
  }

  function evidenceStub(parentA: V3PopArtifact, parentB: V3PopArtifact) {
    return (async (input: { runDirs: readonly string[] }) => {
      const planId = input.runDirs[0]!.includes("a-run") ? parentA.plan.planId! : parentB.plan.planId!
      return {
        records: [{ planId }, { planId }],
        report: { metrics: [{ id: "hp_adv_r1", auc: { estimate: 0.2 }, distribution: { measuredN: 2, mean: 0.5 }, coverage: { unavailable: 0 } }] },
        errors: [],
        poolId: "E2",
      } as unknown as LoadV3EvolutionEvidenceResult
    }) as never
  }

  it("crossover 的 TH 进产物字段也进 thought.md；双父 provenance 与 summary 分字段", async () => {
    const outDir = await makeDir()
    const parentA = await makeParent(outDir, "pa", makeGeneral("setup", 50))
    const parentB = await makeParent(outDir, "pb", makeGeneral("pressure", 70))
    const ports = createV3PopulationOperatorPorts({
      config: makeConfig(), workspaceRoot: outDir, ledger, ownCardFaces: "卡面",
      llm: scriptedLlm([crossoverReply(parentA, parentB, TH)]),
      evidenceLoader: evidenceStub(parentA, parentB),
    })
    const artifact = await ports.crossover({
      generation: 3,
      neRound: 1,
      parents: [parentA, parentB],
      parentTrainingDirs: [["/ev/a-run"], ["/ev/b-run"]],
      outDir,
    })
    expect(thinkingHistoryIssue(artifact.thoughtSummary)).toBeNull()
    expect(measureWordsOf(artifact.thoughtSummary!)).toBeGreaterThanOrEqual(200)
    const thoughtFile = await readFile(join(artifact.dir, "thought.md"), "utf-8")
    expect(thoughtFile.trim()).toBe(TH.trim())
    // summary 是人读一行，双父 provenance 走 enhancements（两者不混）
    expect(artifact.summary).not.toContain("parentA(")
    const provenance = JSON.stringify(artifact.enhancements?.provenance)
    expect(provenance).toContain("parentA(")
    expect(provenance).toContain("parentB(")
  })

  it("TH 缺失 ⇒ crossover 判失败（不静默补空）", async () => {
    const outDir = await makeDir()
    const parentA = await makeParent(outDir, "pa", makeGeneral("setup", 50))
    const parentB = await makeParent(outDir, "pb", makeGeneral("pressure", 70))
    const ports = createV3PopulationOperatorPorts({
      config: makeConfig(), workspaceRoot: outDir, ledger, ownCardFaces: "卡面",
      llm: scriptedLlm([crossoverReply(parentA, parentB, undefined)]),
      evidenceLoader: evidenceStub(parentA, parentB),
      repairs: 0,
    })
    const error = await ports
      .crossover({
        generation: 1,
        neRound: 1,
        parents: [parentA, parentB],
        parentTrainingDirs: [["/ev/a-run"], ["/ev/b-run"]],
        outDir,
      })
      .catch((thrown: unknown) => thrown)
    expect((error as V3OperatorError).code).toBe("static-check-failed")
    expect((error as V3OperatorError).issues.join("\n")).toMatch(/thoughtSummary/)
  })

  it("h* 的 planId 用装载后的 generalId（不是 behaviorId）", async () => {
    const outDir = await makeDir()
    const bestPlan = makeGeneral("best-intent")
    const best = await makeParent(outDir, "best2", bestPlan)
    // 夹具前提：两者确实不同
    expect(best.behaviorId).not.toBe(bestPlan.planId)
    const llm = scriptedLlm([JSON.stringify({
      schema: V3_INSIGHT_MAPPING_SCHEMA,
      variants: [{
        fromInsight: ["D1"],
        variantNote: "结构改动说明足够长",
        thoughtSummary: TH,
        plan: makeGeneral("injected2"),
      }],
    })])
    const ports = createV3PopulationOperatorPorts({
      config: makeConfig(), workspaceRoot: outDir, ledger, ownCardFaces: "卡面", llm,
    })
    const artifacts = await ports.metaInject({
      generation: 6,
      insight: asPopInsight(STRUCTURED),
      ownFaces: ["雷神"],
      best,
      count: 1,
      outDir,
    })
    const prompt = llm.seen[0]!
    expect(prompt).toContain(`planId: ${bestPlan.planId}`)
    expect(prompt).not.toContain(`planId: ${best.behaviorId}`)
    // ME2 产物同样带 TH
    expect(thinkingHistoryIssue(artifacts[0]!.thoughtSummary)).toBeNull()
    const thoughtFile = await readFile(join(artifacts[0]!.dir, "thought.md"), "utf-8")
    expect(thoughtFile.trim()).toBe(TH.trim())
  })

  it("ME2 变体缺 TH ⇒ 判失败", async () => {
    const outDir = await makeDir()
    const ports = createV3PopulationOperatorPorts({
      config: makeConfig(), workspaceRoot: outDir, ledger, ownCardFaces: "卡面",
      llm: scriptedLlm([JSON.stringify({
        schema: V3_INSIGHT_MAPPING_SCHEMA,
        variants: [{
          fromInsight: ["D1"],
          variantNote: "结构改动说明足够长",
          plan: makeGeneral("no-th"),
        }],
      })]),
      repairs: 0,
    })
    const error = await ports
      .metaInject({
        generation: 7,
        insight: asPopInsight(STRUCTURED),
        ownFaces: ["雷神"],
        best: null,
        count: 1,
        outDir,
      })
      .catch((thrown: unknown) => thrown)
    expect((error as V3OperatorError).code).toBe("static-check-failed")
    expect((error as V3OperatorError).issues.join("\n")).toMatch(/thoughtSummary/)
  })
})
