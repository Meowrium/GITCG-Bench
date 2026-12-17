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
 * V3 策略改进消融管线离线端到端集成测试（0 真实 LLM 请求）：
 *
 * 使用 `startMockLlm` loopback 假端点（127.0.0.1:0）驱动真实子进程 CLI
 * （`plan:author` / `plan:reflect` / `plan:rewrite`）与真实对局引擎（`runV3Games` /
 * `GI_TCG_AUTHOR_ASSETS=repository`），端到端验证：
 * - 臂 B（`v3_prompt_fix`）：提示词旁档含定向修复文案、消除冲突表述；
 * - 臂 C（`v3_default_opener`）：Single 无 `when` 默认首发覆盖通过起草与演化循环、
 *   写出 `r0/general-control.json`、执行两阶段 `E_r` 切分与聚类 bootstrap；
 * - 臂 D（`v3_independent_single`）：Single 无 `--general-plan` 独立起草并落盘
 *   `mode: "independent"`，`plan:rewrite` 跳过 Stage A General 并保留 `mode: "independent"`。
 */

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { acceptV3PortfolioArtifact, createV3Actors } from "./v3-actors.js"
import { BudgetLedger } from "./v3-budget.js"
import { validateV3Config, type V3ConfigV1, type V3StrategyProfile } from "./v3-config.js"
import { runV3Cycle } from "./v3-cycle.js"
import { createV3GamePorts } from "./v3-games-ports.js"
import { startMockLlm, type MockLlm, type ScriptedReply } from "./v3-mock-llm.js"
import { createFixedR1MechanicMetricSet } from "../metric-presets.js"
import type { PlanPortfolioV1 } from "../portfolio.js"
import { assertSeedPoolsV1 } from "../seed-pools.js"
import { computePlanId } from "../validate.js"
import {
  freshSeedPoolsOf,
  smokeOpponentPlan,
  V3_SMOKE_GAME_VERSION,
  V3_SMOKE_KEY_CARD,
  V3_SMOKE_METRIC_IDS,
  V3_SMOKE_OUR_DECK,
  V3_SMOKE_PUBLIC_A_DECK,
  V3_SMOKE_PUBLIC_B_DECK,
  V3_SMOKE_TRAINING_DECK,
} from "../../../../scripts/ops/v3-smoke-inputs.js"

const PUBLIC_C_DECK = "AZGxyisOAaGR4mcPCBGh43sPCiHR954QDIEx+rQQDNGx/7wRDKLBDL0RDbJxEMgRDfEB"
const MODEL_NAME = "v3-ablation-offline-model"

function routeCompareReply(): ScriptedReply {
  const axis = (id: string, keyCard: number | null, secondSkill: number) => ({
    id,
    ...(keyCard !== null ? { keyCard } : {}),
    actions: [
      { kind: "useSkill", defId: 14071 },
      { kind: "useSkill", defId: secondSkill },
    ],
    r1Dice: { start: 8, shared: [], branch: [{ on: "skill", dice: 3 }], totalSpent: 3, end: 5 },
    r1EndEnergy: [{ characterDefId: 1407, energy: 1 }],
    rationale: `axis ${id}`,
    tradeoff: `tradeoff ${id}`,
  })
  return {
    content: JSON.stringify({
      action: "route_compare",
      sharedPrefix: [],
      mainAxis: axis("main", null, 14072),
      branches: [axis("branch-a", V3_SMOKE_KEY_CARD, 11041)],
    }),
  }
}

function authorPlanReply(opts: {
  action: "draft" | "final"
  chooseActive: Array<{ characterDefId: number; when?: unknown[]; reason: string }>
  insertBefore?: string
}): ScriptedReply {
  const body = {
    version: "GamePlanV2",
    parentPlanId: null,
    createdAt: "2026-12-14T00:00:00.000Z",
    author: MODEL_NAME,
    context: {
      deckCode: V3_SMOKE_OUR_DECK,
      opponent: { kind: "unknown_deck" },
      gameVersion: V3_SMOKE_GAME_VERSION,
    },
    predictions: { winRateEstimate: 0.5, expectedRounds: 4, confidence: 0.3, keyThreats: [] },
    opening: { chooseActive: opts.chooseActive, mulligan: [], reroll: [] },
    phases: [],
    rules: [
      {
        priority: 10,
        ...(opts.insertBefore !== undefined ? { insertBefore: opts.insertBefore } : {}),
        when: [{ field: "dice.total", op: ">=", value: 3 }],
        then: { action_case: "useSkill", skill_def_id: 14072 },
        reason: "雷神元素战技开局铺雷",
      },
      {
        priority: 90,
        when: [],
        then: { action_case: "declareEnd" },
        reason: "收尾结束回合",
      },
    ],
    fallback: { policy: "conservative" },
    intents: [],
  }
  return { content: JSON.stringify({ action: opts.action, plan: { ...body, planId: computePlanId(body as never) } }) }
}

interface WorkspaceFixture {
  dir: string
  config: V3ConfigV1
  seedPools: ReturnType<typeof assertSeedPoolsV1>
}

function buildWorkspace(root: string, name: string, profile: V3StrategyProfile): WorkspaceFixture {
  const dir = join(root, name)
  mkdirSync(join(dir, "refs"), { recursive: true })
  const entropyHex = createHash("sha256").update(`ablation-offline:${name}`, "utf8").digest("hex")
  const seedGen = freshSeedPoolsOf({ entropyHex, gamesPerOpponentPerRound: 8, rounds: 1 })
  const seedPools = assertSeedPoolsV1(seedGen.pools)
  writeFileSync(join(dir, "seed-pools.json"), `${JSON.stringify(seedPools, null, 2)}\n`)
  writeFileSync(join(dir, "metric-set.json"), `${JSON.stringify(createFixedR1MechanicMetricSet(), null, 2)}\n`)

  const oppSpecs = [
    { id: "train-a", deckCode: V3_SMOKE_TRAINING_DECK },
    { id: "train-b", deckCode: V3_SMOKE_PUBLIC_A_DECK },
    { id: "pub-a", deckCode: V3_SMOKE_PUBLIC_B_DECK },
    { id: "pub-b", deckCode: PUBLIC_C_DECK },
  ] as const
  const frozen = oppSpecs.map((spec) => {
    const plan = smokeOpponentPlan(spec.deckCode)
    const relPath = `refs/${spec.id}.r0.json`
    const body = `${JSON.stringify(plan, null, 2)}\n`
    writeFileSync(join(dir, relPath), body)
    return {
      id: spec.id,
      deckCode: spec.deckCode,
      planPath: relPath,
      planId: plan.planId,
      planSha256: createHash("sha256").update(body, "utf8").digest("hex"),
    }
  })

  const config: V3ConfigV1 = {
    schema: "plan-evolution-v3/1",
    runId: `run-${name}`,
    arm: "v3-mental",
    gameVersion: V3_SMOKE_GAME_VERSION,
    rounds: 1,
    authorTurns: 3,
    fastTurns: 3,
    rewriteTurns: 3,
    deckCode: V3_SMOKE_OUR_DECK,
    outDir: "out",
    seedPoolsPath: "seed-pools.json",
    publicOpponents: frozen.slice(2),
    evolutionOpponents: [{ id: "train-group", opponents: frozen.slice(0, 2) }],
    crn: { gamesPerOpponentPerRound: 8, seedsFromEvidencePool: true },
    caps: { games: 1000, calls: 64, tokens: 8_000_000 },
    models: { author: { model: MODEL_NAME } },
    metrics: { setPath: "metric-set.json", metricIds: [...V3_SMOKE_METRIC_IDS] },
    strategyConfig: {
      profile,
      quickGamesPerOpponent: 4,
      clusterBySeed: true,
      recordGeneralControl: true,
    },
  }
  const checked = validateV3Config(config, { workspaceRoot: dir, seedPools })
  if (!checked.ok) throw new Error(`invalid fixture config: ${checked.errors.join("; ")}`)
  return { dir, config, seedPools }
}

function opponentDeckFromUserPrompt(userText: string): string | null {
  if (userText.includes(V3_SMOKE_TRAINING_DECK)) return "train-a"
  if (userText.includes(V3_SMOKE_PUBLIC_A_DECK)) return "train-b"
  return null
}

let tmpRoot = ""
const mocks: MockLlm[] = []

beforeAll(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "v3-ablation-offline-"))
})

afterAll(async () => {
  for (const mock of mocks) await mock.close()
  if (tmpRoot && process.env.KEEP_V3_OFFLINE_ARTIFACTS !== "1") {
    rmSync(tmpRoot, { recursive: true, force: true })
  }
})

describe("V3 策略消融离线端到端集成（Arm B / C / D，0 付费出网）", () => {
  it("Arm B (v3_prompt_fix)：子进程提示词旁档含定向修复表述且消除冲突措辞", async () => {
    const fx = buildWorkspace(tmpRoot, "arm-b", "v3_prompt_fix")
    const singleScript = (insertBefore?: string): ScriptedReply[] => [
      routeCompareReply(),
      authorPlanReply({ action: "draft", chooseActive: [], insertBefore }),
      authorPlanReply({ action: "final", chooseActive: [], insertBefore }),
    ]
    const mock = await startMockLlm({
      replies: {
        general: [
          routeCompareReply(),
          authorPlanReply({ action: "draft", chooseActive: [{ characterDefId: 1407, reason: "General 雷神首发" }] }),
          authorPlanReply({ action: "final", chooseActive: [{ characterDefId: 1407, reason: "General 雷神首发" }] }),
        ],
        "single-train-a": singleScript("global:10"),
        "single-train-b": singleScript("global:10"),
      },
      sessionKeyOf: ({ messages }) => {
        const u = messages.find((m) => m.role === "user")?.content ?? ""
        const opp = opponentDeckFromUserPrompt(u)
        return opp ? `single-${opp}` : "general"
      },
    })
    mocks.push(mock)

    const budgetDir = join(fx.dir, "budget")
    await BudgetLedger.init({ dir: budgetDir, maxCalls: 64, maxGames: 1000, maxTokens: 8_000_000 })
    const runDir = join(fx.dir, "out")
    const actors = createV3Actors({
      config: fx.config,
      workspaceRoot: fx.dir,
      budgetDir,
      runDir,
      env: {
        ...process.env,
        GI_TCG_AUTHOR_ASSETS: "repository",
        OPENAI_BASE_URL: mock.url,
        OPENAI_API_KEY: "offline-test-key",
        OPENAI_MODEL: MODEL_NAME,
      },
      timeouts: { authorMs: 240_000, reflectMs: 240_000, rewriteMs: 240_000 },
    })

    const artifact = await actors.author()
    expect(existsSync(artifact.portfolio)).toBe(true)
    const generalPrompt = readFileSync(join(runDir, "author", "stages", "general", "draft.json.prompt.txt"), "utf-8")
    const singlePrompt = readFileSync(join(runDir, "author", "stages", "single-train-a", "draft.json.prompt.txt"), "utf-8")
    for (const txt of [generalPrompt, singlePrompt]) {
      expect(txt).toContain("[single.head, general.head, single.floor(unanchored), general.floor]")
      expect(txt).not.toContain("Single layer is prepended as a whole and unmatched decisions descend to General")
    }
    expect(mock.rejectedPathCount).toBe(0)
  }, 600_000)

  it("Arm C (v3_default_opener)：无 when 默认首发覆盖 + 两阶段 E_r 切分 + 聚类 bootstrap + r0 General 对照", async () => {
    const fx = buildWorkspace(tmpRoot, "arm-c", "v3_default_opener")
    const defaultSingleOpener = [
      {
        characterDefId: 1107,
        reason: "counterfactual: vs General 1407 opener, 1107 leads faster cryo resonance tempo in rounds 1-2",
      },
    ]
    const singleScript = (): ScriptedReply[] => [
      routeCompareReply(),
      authorPlanReply({ action: "draft", chooseActive: defaultSingleOpener, insertBefore: "global:10" }),
      authorPlanReply({ action: "final", chooseActive: defaultSingleOpener, insertBefore: "global:10" }),
    ]
    const patchOf = (dice: number): ScriptedReply => ({
      content: JSON.stringify({
        action: "patch",
        predictionPostmortem: "放宽 General R1 骰门槛至 dice.total >= " + dice,
        ops: [{
          op: "revise",
          ruleRef: "general:global:10",
          when: [{ field: "dice.total", op: ">=", value: dice }],
          reason: `R1 骰门槛微调至 >= ${dice}`,
        }],
      }),
    })
    const reflectFinal: ScriptedReply = {
      content: JSON.stringify({
        action: "final",
        result: {
          predictionPostmortem: "General 骰门槛调整已生效。",
          ruleVerdicts: [
            { ruleRef: "general:global:10", verdict: "revise", justification: "放宽触发条件" },
            { ruleRef: "general:global:90", verdict: "keep", justification: "兜底保持" },
            { ruleRef: "general:opening:0", verdict: "keep", justification: "首发保持" },
            { ruleRef: "single:train-a:global:10", verdict: "keep", justification: "对水债规则保持" },
            { ruleRef: "single:train-a:global:90", verdict: "keep", justification: "兜底保持" },
            { ruleRef: "single:train-a:opening:0", verdict: "keep", justification: "无 when 默认首发保持" },
            { ruleRef: "single:train-b:global:10", verdict: "keep", justification: "对一斗规则保持" },
            { ruleRef: "single:train-b:global:90", verdict: "keep", justification: "兜底保持" },
            { ruleRef: "single:train-b:opening:0", verdict: "keep", justification: "无 when 默认首发保持" },
          ],
        },
      }),
    }

    const mock = await startMockLlm({
      replies: {
        general: [
          routeCompareReply(),
          authorPlanReply({ action: "draft", chooseActive: [{ characterDefId: 1407, reason: "General 雷神首发" }] }),
          authorPlanReply({ action: "final", chooseActive: [{ characterDefId: 1407, reason: "General 雷神首发" }] }),
        ],
        "single-train-a": singleScript(),
        "single-train-b": singleScript(),
        reflect: [patchOf(5), patchOf(4), reflectFinal],
      },
      sessionKeyOf: ({ messages }) => {
        const u = messages.find((m) => m.role === "user")?.content ?? ""
        if (u.includes("Decision-point evidence") || u.includes("# patch revision protocol") || u.includes("Total sample")) {
          return "reflect"
        }
        const opp = opponentDeckFromUserPrompt(u)
        return opp ? `single-${opp}` : "general"
      },
    })
    mocks.push(mock)

    const budgetDir = join(fx.dir, "budget")
    const ledger = await BudgetLedger.init({ dir: budgetDir, maxCalls: 64, maxGames: 1000, maxTokens: 8_000_000 })
    const outDir = join(fx.dir, "out")
    const common = {
      config: fx.config,
      workspaceRoot: fx.dir,
      seedPools: fx.seedPools,
      runDir: outDir,
      budgetDir,
      ledger,
      reserve: async () => {},
      env: {
        ...process.env,
        GI_TCG_AUTHOR_ASSETS: "repository",
        OPENAI_BASE_URL: mock.url,
        OPENAI_API_KEY: "offline-test-key",
        OPENAI_MODEL: MODEL_NAME,
      },
      timeouts: { authorMs: 240_000, reflectMs: 240_000, rewriteMs: 240_000 },
    }
    const cycleRes = await runV3Cycle({
      rounds: 1,
      seedPools: fx.seedPools,
      outDir,
      ports: {
        ...createV3Actors(common),
        ...createV3GamePorts(common),
        usage: async () => (await ledger.snapshot()).committed,
      },
      options: {
        quickGamesPerOpponent: 4,
        fullGamesPerOpponent: 8,
        clusterBySeed: true,
        recordGeneralControl: true,
      },
    })

    expect(cycleRes.checkpoints).toHaveLength(2)
    expect(existsSync(join(outDir, "r0", "general-control.json"))).toBe(true)
    const gc = JSON.parse(readFileSync(join(outDir, "r0", "general-control.json"), "utf-8")) as {
      schema: string
      clusterBySeed: boolean
      matches: number
      merged: { method: { clusterBySeed?: boolean } }
    }
    expect(gc.schema).toBe("v3-general-control/1")
    expect(gc.clusterBySeed).toBe(true)
    expect(gc.matches).toBe(16)
    expect(gc.merged.method.clusterBySeed).toBe(true)

    const gateJson = JSON.parse(readFileSync(join(outDir, "r1", "gate.json"), "utf-8")) as {
      stage?: string
      stage1Gate?: { guard: string }
      gate: { decision: string; pools: Array<{ reading?: { method: { clusterBySeed?: boolean } } }> }
    }
    expect(["quick", "confirm"]).toContain(gateJson.stage)
    expect(existsSync(join(outDir, "r1", "child-stage1"))).toBe(true)
    if (gateJson.stage === "quick") {
      expect(existsSync(join(outDir, "r1", "child-stage2"))).toBe(false)
    } else {
      expect(gateJson.stage1Gate?.guard).toBe("inconclusive")
      expect(existsSync(join(outDir, "r1", "child-stage2"))).toBe(true)
    }
    expect(mock.rejectedPathCount).toBe(0)
  }, 900_000)

  it("Arm D (v3_independent_single)：无 --general-plan 独立起草，且 slow rewrite 跳过 Stage A 并保留 mode='independent'", async () => {
    const fx = buildWorkspace(tmpRoot, "arm-d", "v3_independent_single")
    const indepScript = (): ScriptedReply[] => [
      routeCompareReply(),
      authorPlanReply({ action: "draft", chooseActive: [{ characterDefId: 1107, reason: "independent single 首发申鹤" }] }),
      authorPlanReply({ action: "final", chooseActive: [{ characterDefId: 1107, reason: "independent single 首发申鹤" }] }),
    ]
    const rewriteSingleReply = (targetLayer: string, diceThreshold: number): ScriptedReply => ({
      content: JSON.stringify({
        action: "final",
        result: {
          version: "RewritePlanResultV1",
          targetLayer,
          architectureSummary: "自包含 V2 独立重写（无 insertBefore、有首发）",
          counterfactualDiagnosis: [
            {
              evidenceRef: "game-0001 R1",
              observedAction: "首回合 dice >= 3 直接用战技",
              counterfactualAction: `收紧到 dice >= ${diceThreshold} 再开战技`,
              expectedMechanismShift: "避免低骰强开丢失换人节奏",
              structuralChange: "在独立 Single 意图内调整骰门槛",
            },
            {
              evidenceRef: "game-0002 R2",
              observedAction: "尾盘继续消耗零散骰",
              counterfactualAction: "留骰早结束抢下一轮先手",
              expectedMechanismShift: "降低被反打损失",
              structuralChange: "收敛 floor declareEnd",
            },
          ],
          revisedPlan: {
            version: "GamePlanV2",
            intents: [{
              id: "solo_core",
              entry_priority: 100,
              entry_when: [],
              rules: [{
                priority: 10,
                when: [{ field: "dice.total", op: ">=", value: diceThreshold }],
                then: { action_case: "useSkill", skill_def_id: 14072 },
                reason: "独立意图内按骰门槛铺雷",
              }],
              next: [],
            }],
            opening: { chooseActive: [{ characterDefId: 1107, reason: "independent opener 申鹤" }], mulligan: [], reroll: [] },
            phases: [],
            rules: [
              { priority: 20, when: [{ field: "dice.total", op: ">=", value: 3 }], then: { action_case: "useSkill", skill_def_id: 14072 }, reason: "可执行铺雷" },
              { priority: 90, when: [], then: { action_case: "declareEnd" }, reason: "独立兜底结束" },
            ],
            fallback: { policy: "conservative" },
          },
        },
      }),
    })

    const mock = await startMockLlm({
      replies: {
        general: [
          routeCompareReply(),
          authorPlanReply({ action: "draft", chooseActive: [{ characterDefId: 1407, reason: "General 雷神首发" }] }),
          authorPlanReply({ action: "final", chooseActive: [{ characterDefId: 1407, reason: "General 雷神首发" }] }),
        ],
        "author-train-a": indepScript(),
        "author-train-b": indepScript(),
        "rewrite-single:train-a": [rewriteSingleReply("single:train-a", 4)],
        "rewrite-single:train-b": [rewriteSingleReply("single:train-b", 4)],
      },
      sessionKeyOf: ({ messages }) => {
        const u = messages.find((m) => m.role === "user")?.content ?? ""
        if (u.includes("# Target layer: single:train-a")) return "rewrite-single:train-a"
        if (u.includes("# Target layer: single:train-b")) return "rewrite-single:train-b"
        const opp = opponentDeckFromUserPrompt(u)
        return opp ? `author-${opp}` : "general"
      },
    })
    mocks.push(mock)

    const budgetDir = join(fx.dir, "budget")
    await BudgetLedger.init({ dir: budgetDir, maxCalls: 64, maxGames: 1000, maxTokens: 8_000_000 })
    const runDir = join(fx.dir, "out")
    const actors = createV3Actors({
      config: fx.config,
      workspaceRoot: fx.dir,
      budgetDir,
      runDir,
      env: {
        ...process.env,
        GI_TCG_AUTHOR_ASSETS: "repository",
        OPENAI_BASE_URL: mock.url,
        OPENAI_API_KEY: "offline-test-key",
        OPENAI_MODEL: MODEL_NAME,
      },
      timeouts: { authorMs: 240_000, reflectMs: 240_000, rewriteMs: 240_000 },
    })

    const authored = await actors.author()
    const singlePrompt = readFileSync(join(runDir, "author", "stages", "single-train-a", "draft.json.prompt.txt"), "utf-8")
    expect(singlePrompt).not.toContain("# Finalized General layer")
    expect(singlePrompt).toContain("Independent Single mode")
    const manifestR0 = JSON.parse(readFileSync(authored.portfolio, "utf-8")) as PlanPortfolioV1
    expect(manifestR0.singles.every((s) => s.mode === "independent")).toBe(true)

    const e1 = fx.seedPools.pools.find((p) => p.id === "E1")!
    const gamePorts = createV3GamePorts({ config: fx.config, workspaceRoot: fx.dir, seedPools: fx.seedPools, reserve: async () => {} })
    const e1Batch = await gamePorts.evidence(authored, e1, join(fx.dir, "e1-batch"))

    const slowOut = join(runDir, "r1-slow", "proposal")
    const child = await actors.revise({
      parent: authored,
      path: "slow",
      round: 1,
      trainingDirs: [...e1Batch.trainingDirs],
      outDir: slowOut,
    })

    // Stage A General 重写被跳过：无 general prompt/result；两个 Single 保留 mode='independent'
    expect(existsSync(join(slowOut, "rewrite.v3.general.prompt.txt"))).toBe(false)
    expect(existsSync(join(slowOut, "rewrite.v3.general.result.json"))).toBe(false)
    const manifestR1 = JSON.parse(readFileSync(child.portfolio, "utf-8")) as PlanPortfolioV1
    expect(manifestR1.singles.every((s) => s.mode === "independent")).toBe(true)
    const accepted = await acceptV3PortfolioArtifact({
      manifestPath: child.portfolio,
      expectedGameVersion: fx.config.gameVersion,
      expectedModes: { "train-a": "independent", "train-b": "independent" },
    })
    expect(accepted.artifact.behaviorId).toBe(child.behaviorId)
    expect(child.behaviorId).not.toBe(authored.behaviorId)
    expect(mock.rejectedPathCount).toBe(0)
  }, 900_000)
})
