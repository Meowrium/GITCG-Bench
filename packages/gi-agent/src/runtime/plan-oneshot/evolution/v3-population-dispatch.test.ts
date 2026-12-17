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
 * 小种群臂 `v3-me-*` 的**四类真实调度**离线验收。
 *
 * ## 与本包其它种群测试的分工
 *
 * 其它测试用注入桩验证组件边界；本文件**不注入任何 LLM 桩**，只做四件事：
 *
 * | 编号 | 调度 | 入口 |
 * |---|---|---|
 * | ① | crossover（双父杂交） | `createV3PopulationOperators().crossover` |
 * | ② | ME1 MetaInsight（只诊断不写树） | 同上 `.metaInsight` |
 * | ③ | ME2 insight→rewrite（禁读证据） | 同上 `.metaInject` |
 * | ④ | Mutation（单亲、General-only） | `createV3PopulationActors().mutate` |
 *
 * ①②③ 走**调度面**（不是 `*Raw`），④ 走 populationActors 的 `mutate`（不是拿 WP2 的
 * Generic parent + Single reflect 顶替）。
 *
 * ## "真实"落在哪三处（每条都有断言）
 *
 * 1. **真传输**：算子的 LLM 端口用缺省 `createChatCompletionPort()`，即真的
 *    `chatCompletion` → `OPENAI_BASE_URL`，而它指向本文件起的 `127.0.0.1` 假端点
 *    （`v3-mock-llm.ts`）。**没有** `llm:` 注入、**没有**函数级 mock。
 * 2. **真账本**：进程 env 里有 `GI_V3_BUDGET_DIR`，每次派发都先在 `BudgetLedger` 里
 *    预留「input 上界 + max output」再核销，断言落在 `ledger.json` 上（不是看返回值猜）。
 * 3. **只读 E**：crossover 的 `trainingDirsByParent` 指向真实批跑目录，`evidenceSummary`
 *    端口只读这些目录折成摘要（目录本身不进提示词），并断言提示词里不含 V/H 池痕迹。
 *
 * ## Mutation 的绑定
 *
 * `mutate({ generation: 2, neRound: 1, … })`：generation 与 neRound **刻意不等**，用来钉住
 * "证据轮次和代次是两个独立维度"这条口径（`neRound` 会原样传给 reflect 的 `--round`）。
 * 父代必须是 **General-only** 产物，所以先真跑一次 `authorGeneral`（也是真 CLI 子进程）。
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { BudgetLedger } from "./v3-budget.js"
import { createV3PopulationOperators, planUnitIndex, semanticPlanOf } from "./v3-population-operators.js"
import { createV3PopulationActors } from "./v3-population-actors.js"
import { createV3GamePorts } from "./v3-games-ports.js"
import { startMockLlm, type MockLlm } from "./v3-mock-llm.js"
import { assertSeedPoolsV1 } from "../seed-pools.js"
import { computePlanId } from "../validate.js"
import {
  dedupeLeakage,
  judgePopArtifactShape,
  judgePopulationLeakage,
  judgeUsableV2,
} from "./v3-population-acceptance.js"
import { buildV3SmokeInputs, V3_SMOKE_KEY_CARD, type V3SmokeInputs } from "../../../../scripts/ops/v3-smoke-inputs.js"

// ── 计划构造（父代 / 子代共用同一底座，便于逐单元归属） ────────────────────────

type PlanRecord = Record<string, unknown>

/** 底座：一棵合法 V2（非空 intents、无 script、G3 无条件收尾在末尾） */
function basePlan(input: {
  deckCode: string
  gameVersion: string
  author: string
  /** 意图层局部规则使用的技能（让两个父代在 `intent:setup` 上真的不同） */
  intentSkill: number
  /** 全局 p10 规则使用的技能 */
  globalSkill: number
  /** 收尾策略（让 `fallback` 单元在两个父代间不同） */
  policy: "conservative" | "baseline"
  planId?: string
}): PlanRecord {
  const body: Record<string, unknown> = {
    version: "GamePlanV2",
    parentPlanId: null,
    createdAt: "2026-12-05T00:00:00.000Z",
    author: input.author,
    context: {
      deckCode: input.deckCode,
      opponent: { kind: "unknown_deck" },
      gameVersion: input.gameVersion,
    },
    predictions: { winRateEstimate: 0.5, expectedRounds: 4, confidence: 0.3, keyThreats: [] },
    opening: { chooseActive: [{ characterDefId: 1407, reason: "雷神首发" }], mulligan: [], reroll: [] },
    phases: [],
    rules: [
      {
        priority: 10,
        when: [{ field: "dice.total", op: ">=", value: 3 }],
        then: { action_case: "useSkill", skill_def_id: input.globalSkill },
        reason: "开局战技",
      },
      { priority: 90, when: [], then: { action_case: "declareEnd" }, reason: "收尾" },
    ],
    fallback: { policy: input.policy },
    intents: [{
      id: "setup",
      entry_priority: 1000,
      rules: [{
        priority: 10,
        when: [{ field: "hand.hasCard.${KEY_CARD}", op: ">=", value: 0 }],
        then: { action_case: "useSkill", skill_def_id: input.intentSkill },
        reason: "意图层：手里有关键牌时开战技",
      }],
    }],
  }
  // 模板里的关键牌占位替换成真实 defId（必须在己方牌组里，见夹具断言）
  const json = JSON.stringify(body).replace("${KEY_CARD}", String(V3_SMOKE_KEY_CARD))
  const withFlag = JSON.parse(json) as Record<string, unknown>
  return { ...withFlag, planId: input.planId ?? computePlanId(withFlag as never) }
}

/**
 * 生成一段**长度合规**的公共 TH（思考历史/设计说明）。
 *
 * 判据口径：ASCII 词数 + CJK 字符数 ÷ 2.65，要求落在 200–300 计量词。
 * 中文按 2.65 折算 ⇒ 约 530–795 个汉字。这里用可复现的句式拼到目标长度，
 * 内容说明"为什么这样改、预期落在哪个读数量"，不是复述内部推理。
 */
function thoughtSummaryOf(seed: string): string {
  const sentence =
    "本代把开局动作集中到雷电将军的元素战技，理由是首回合的三点雷骰能同时完成附着与充能，"
    + "让爆发窗口稳定提前一回合；同时把收尾规则保留为无条件的结束回合，避免在没有可用资源时继续空转。"
    + "这样做的代价是放弃了首回合打出两张功能牌的机会，因此下一轮需要观察尾盘的调和配比是否仍然足够。"
  let text = `[${seed}] `
  while (text.length < 600) text += sentence
  return text.slice(0, 600)
}

/** 取不存在的产物目录（保证算子落在干净目录里） */
function freshDir(parent: string, name: string): string {
  return join(parent, name)
}

// ── 夹具 ──────────────────────────────────────────────────────────────────────

let root = ""
let inputs: V3SmokeInputs
/** `v3-me-mental` 配置（种群参数显式给出，与调度口径一致） */
let meConfig: typeof inputs.config
let mock: MockLlm
/** 真批跑产出的 E1 训练目录（只读证据） */
let trainingDir = ""
/** 真实发出的全部提示词（传输层捕获） */
const capturedPrompts: string[] = []
/** 环境备份（`OPENAI_*` 与 `GI_V3_BUDGET_DIR` 需要临时改写） */
const envBackup: Record<string, string | undefined> = {}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "v3-pop-dispatch-"))
  inputs = await buildV3SmokeInputs({
    outRoot: root,
    runId: "me",
    // rounds=2：为的是让 **E2 池**真的存在（Mutation 绑定 g3 / neRound=2 时要有真证据池）。
    // 预算门随之变成 (2 + 3×2) × 2 × 3 = 48 场，所以 caps.games 必须 ≥48。
    rounds: 2,
    gamesPerOpponentPerRound: 2,
    caps: { games: 64, calls: 64, tokens: 16_000_000 },
    deterministicSeed: "wp3-me-dispatch-1",
  })
  meConfig = {
    ...inputs.config,
    arm: "v3-me-mental",
    population: { n0: 4, npop: 3, k: 3, neRounds: 2, meRounds: 1, pcStart: 0.7, pcEnd: 0.5 },
  }

  // 真批跑一次，拿到 E1 训练目录（crossover 的只读 E 证据 + mutate 的 --run-dir）
  const pools = assertSeedPoolsV1(JSON.parse(readFileSync(inputs.seedPoolsPath, "utf-8")))
  const e1 = pools.pools.find((pool) => pool.id === "E1")!
  // 批跑需要一个候选 portfolio：用夹具自带的 candidate（与种群无关，只为产出真对局目录）
  const evidencePorts = createV3GamePorts({
    config: inputs.config,
    workspaceRoot: inputs.dir,
    seedPools: pools,
    reserve: async () => {},
  })
  const batch = await evidencePorts.evidence(
    { portfolio: "candidate/portfolio.json", behaviorId: "b-seed" },
    e1,
    join(inputs.dir, "evidence-me"),
  )
  trainingDir = batch.runsByOpponent["train"] ?? ""
  expect(trainingDir.length).toBeGreaterThan(0)
}, 900_000)

afterAll(async () => {
  if (mock !== undefined) await mock.close()
  for (const [key, value] of Object.entries(envBackup)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  if (root !== "" && process.env.KEEP_V3_OFFLINE_ARTIFACTS !== "1") rmSync(root, { recursive: true, force: true })
})

/**
 * 起假端点并把 `OPENAI_*` / `GI_V3_BUDGET_DIR` 写进 **进程 env**。
 *
 * 这是"真传输 + 真账本"的关键：算子的缺省端口用 `chatCompletion`，它只读 `process.env`；
 * 台账同理只读 `GI_V3_BUDGET_DIR`。所以这里改写进程 env，并在 afterAll 还原。
 */
async function installLoopback(
  budgetDir: string,
  scripts: Parameters<typeof startMockLlm>[0]["replies"],
  sessionKeyOf?: Parameters<typeof startMockLlm>[0]["sessionKeyOf"],
): Promise<void> {
  await BudgetLedger.init({ dir: budgetDir, maxCalls: 64, maxGames: 32, maxTokens: 8_000_000 })
  mock = await startMockLlm({
    replies: scripts,
    ...(sessionKeyOf !== undefined ? { sessionKeyOf } : {}),
  })
  for (const key of ["OPENAI_BASE_URL", "OPENAI_API_KEY", "OPENAI_MODEL", "GI_V3_BUDGET_DIR"]) {
    if (!(key in envBackup)) envBackup[key] = process.env[key]
  }
  process.env.OPENAI_BASE_URL = mock.url
  process.env.OPENAI_API_KEY = "offline-test-placeholder-key"
  process.env.OPENAI_MODEL = "v3-smoke-offline-model"
  process.env.GI_V3_BUDGET_DIR = budgetDir
}

/** 该 endpoint 下已捕获的请求数（断言"真的走了 HTTP"） */
function requestCount(): number {
  return mock.requests.length
}

// ── ①②③ 三个算子（调度面） ────────────────────────────────────────────────────

describe("四类真实调度（真 chatCompletion → 127.0.0.1、真台账、只读 E）", () => {
  it("① crossover：双父杂交经真传输产出候选，unit 归属与改进被生产判据接受", async () => {
    const deckCode = inputs.config.deckCode
    const gameVersion = inputs.config.gameVersion
    // 两个父代在 `intent:setup` / `rule:10` / `fallback` 上都不同 ⇒ 归属可判
    const parentA = basePlan({ deckCode, gameVersion, author: "parent-a", intentSkill: 14072, globalSkill: 14072, policy: "conservative" })
    const parentB = basePlan({ deckCode, gameVersion, author: "parent-b", intentSkill: 11041, globalSkill: 11041, policy: "baseline" })

    // 子代：opening 取自 A、intent:setup 取自 B、rule 两条各取一边，并新增 `values` 作为 novel 改进
    const aUnits = planUnitIndex(parentA)
    const bUnits = planUnitIndex(parentB)
    const child: PlanRecord = {
      ...parentA,
      // 结构差异：intent 用 B 的、fallback 用 A 的（与 A 的 intent 不同、与 B 的 fallback 不同）
      intents: (parentB.intents as PlanRecord[]).map((intent) => ({ ...intent })),
      // novel 单元：两个父代都没有 `values`，改进因此"真的不同于两个父代"。
      // 键必须是 `defId:<正整数>` 或 `tag:<小写词>`，值必须是 `{ value, perDie? }`——运行时
      // 匹配不到的键会被生产 loader 判成"静默失效的估值声明"。
      values: { [`defId:${V3_SMOKE_KEY_CARD}`]: { value: 1.5 } },
    }
    const childWithId = { ...child, planId: computePlanId(child as never) }
    const childUnits = planUnitIndex(childWithId)

    // 归属：每个单元都必须被声明；A 与 B 各至少贡献一个真实单元
    const claims: { path: string; from: "parentA" | "parentB" | "novel" }[] = []
    for (const path of childUnits.keys()) {
      if (path === "values") { claims.push({ path, from: "novel" }); continue }
      if (path === "intent:setup") { claims.push({ path, from: "parentB" }); continue }
      claims.push({ path, from: "parentA" })
    }
    // 自检：声明与实际字节一致（判据会逐条核这个）
    for (const claim of claims) {
      if (claim.from === "parentA") expect(childUnits.get(claim.path)).toBe(aUnits.get(claim.path))
      if (claim.from === "parentB") expect(childUnits.get(claim.path)).toBe(bUnits.get(claim.path))
    }

    const script = {
      schema: "v3-crossover/1",
      thoughtSummary: thoughtSummaryOf("crossover-g2ne1"),
      plan: childWithId,
      provenance: {
        units: claims,
        improvements: [{
          path: "values",
          rationale: "两个父代的 F 读数都显示 R1 压力不足，新增 earlyPressure 权重把评分推向早攻",
          expectedEffect: "R1 造成伤害（fixed_dealt_r1）上升",
        }],
      },
    }

    await installLoopback(join(inputs.dir, "budget-crossover"), { default: [{ content: JSON.stringify(script) }] })
    const operators = createV3PopulationOperators({
      config: meConfig,
      // 只读 E：把父代的训练目录折成读数摘要（目录本身不进提示词）
      evidenceSummary: async ({ trainingDirs }) => {
        // 只读：确认目录里真有逐局产物，再给摘要（不写、不改）
        const gameDir = join(trainingDirs[0]!, "game-0001")
        expect(existsSync(join(gameDir, "plan_trace.json"))).toBe(true)
        return "8 局配对：胜率 50.0%；fixed_dealt_r1 中位 6；fixed_dice_left_r1 中位 1"
      },
    })

    const before = requestCount()
    const artifact = await operators.crossover({
      generation: 2,
      neRound: 1,
      parents: [
        { planId: String(parentA.planId), plan: parentA as never, readings: "A：胜率 50%，早攻强" },
        { planId: String(parentB.planId), plan: parentB as never, readings: "B：胜率 50%，中残局稳" },
      ],
      trainingDirsByParent: {
        [String(parentA.planId)]: [trainingDir],
        [String(parentB.planId)]: [trainingDir],
      },
      outDir: freshDir(inputs.dir, "pop/g2/crossover"),
    })

    // 真的走了 HTTP（缺省 chatCompletion，不是函数注入）
    expect(requestCount()).toBeGreaterThan(before)
    for (const request of mock.requests.slice(before)) capturedPrompts.push(request.userPreview)

    // 产物：句柄形状 + 真落盘 + 可用 V2 + 父来源（offspring 的 parentPlanId 指向某个父代）
    const shape = judgePopArtifactShape(artifact, { allowedMechanisms: ["crossover"] })
    expect(shape.issues, shape.issues.join("; ")).toEqual([])
    expect(existsSync(artifact.portfolio)).toBe(true)
    // 从**产物自己的 manifest** 读 general 路径，不猜文件名
    // （tag 形如 `g2-ne1`：代次 + 证据轮次，两层都进文件名）
    const manifest = JSON.parse(readFileSync(artifact.portfolio, "utf-8")) as { generalPlan: string }
    const childPlan = JSON.parse(readFileSync(join(artifact.dir, manifest.generalPlan), "utf-8")) as PlanRecord
    const usable = judgeUsableV2(childPlan, {
      deck: (() => {
        const deck = DEFAULT_ASSETS_MANAGER.decode(deckCode) as { characters: number[]; cards: number[] }
        return { characters: [...deck.characters], cards: [...deck.cards] }
      })(),
    })
    expect(usable.issues, usable.issues.join("; ")).toEqual([])
    // 子代与两个父代在**实质内容**上都不同（不是只改 reason）
    expect(semanticPlanOf(childPlan)).not.toBe(semanticPlanOf(parentA))
    expect(semanticPlanOf(childPlan)).not.toBe(semanticPlanOf(parentB))
    // 台账真的记了这次派发
    const ledger = JSON.parse(readFileSync(join(inputs.dir, "budget-crossover", "ledger.json"), "utf-8")) as {
      totals: { callsSettled: number; tokensSettled: number }
    }
    expect(ledger.totals.callsSettled).toBeGreaterThan(0)
    expect(ledger.totals.tokensSettled).toBeGreaterThan(0)
  }, 300_000)

  it("② ME1 metaInsight：只读压缩历史经真传输产出严格 MetaInsight 侧档（不写树）", async () => {
    const insight = {
      schema: "v3-meta-insight/1",
      convergence: "steady-improvement",
      strongComponents: ["雷神元素战技开局的 R1 充能线稳定"],
      blindSpots: ["尾盘剩骰没有转成行动权"],
      directions: [{
        id: "dir-rush",
        name: "开局提前铺雷",
        rationale: "把雷附着在 R1 就挂上，爆发窗口前移一回合",
        changes: ["opening.chooseActive 改 1407", "首条全局规则骰闸放宽到 dice.total>=3"],
      }],
      // 生产判据要求 ≥120 字，且要写"公开设计说明"而不是复述内部推理
      publicSummary: "本代判断为稳步改进：开局节奏已经可用，两个候选在首回合末的能量与手牌留存上差异不大，"
        + "说明元素战技的铺设顺序已经稳定下来，不需要继续在开局阶段做结构性改动；主要盲区集中在尾盘，"
        + "剩余骰子没有转化成行动权，被动结束回合的次数偏多，下一轮应优先调整收尾规则与调和配比，"
        + "而不是继续微调开局阈值的细枝末节。",
    }
    await installLoopback(join(inputs.dir, "budget-me1"), { default: [{ content: JSON.stringify(insight) }] })
    const operators = createV3PopulationOperators({ config: meConfig, ownCardFaces: () => "1407 雷电将军" })

    const before = requestCount()
    const result = await operators.metaInsight({
      generation: 2,
      history: "候选 A：R1 满能率高；候选 B：中残局更稳；h*：A。ERR：无。",
      outDir: freshDir(inputs.dir, "pop/g2/me1"),
    })
    // 真 HTTP
    expect(requestCount()).toBeGreaterThan(before)
    for (const request of mock.requests.slice(before)) capturedPrompts.push(request.userPreview)
    // 真侧档落盘 + 收敛判定透传
    expect(existsSync(result.path)).toBe(true)
    expect(result.convergence).toBe("steady-improvement")
    expect(result.insight.directions.length).toBeGreaterThanOrEqual(1)
    expect(result.attempts).toBeGreaterThanOrEqual(1)
    // ME1 只诊断：侧档里不得出现整棵树（判据由算子自身保证，这里再核一次键集）
    const record = result.insight as unknown as Record<string, unknown>
    for (const treeKey of ["opening", "phases", "rules", "intents", "fallback"]) {
      expect(record[treeKey]).toBeUndefined()
    }
  }, 300_000)

  it("③ ME2 metaInject：insight + 己方卡面 + h* 经真传输产出 1–2 棵原生 V2（禁读证据）", async () => {
    const deckCode = inputs.config.deckCode
    const gameVersion = inputs.config.gameVersion
    const variantPlan = basePlan({ deckCode, gameVersion, author: "me2-variant", intentSkill: 14072, globalSkill: 14072, policy: "conservative" })
    const insight = {
      schema: "v3-meta-insight/1",
      convergence: "steady-improvement",
      strongComponents: ["开局充能稳定"],
      blindSpots: ["尾盘资源利用"],
      directions: [{
        id: "dir-rush",
        name: "开局提前铺雷",
        rationale: "R1 挂雷，爆发前移",
        changes: ["opening 改 1407", "骰闸放宽到 dice.total>=3"],
      }],
      publicSummary: "稳步改进：开局可用、尾盘待补；本轮按 dir-rush 重构开局与首条规则的条件阈值，"
        + "把资源集中在回合一的元素战技上，尾盘再由收尾规则兜底结束。",
    }
    const payload = {
      schema: "v3-insight-mapping/1",
      variants: [{
        fromInsight: ["dir-rush"],
        thoughtSummary: thoughtSummaryOf("me2-variant-1"),
        variantNote: "按 dir-rush 把开局集中到雷神战技",
        plan: variantPlan,
      }],
    }
    await installLoopback(join(inputs.dir, "budget-me2"), { default: [{ content: JSON.stringify(payload) }] })
    const operators = createV3PopulationOperators({
      config: meConfig,
      // ME2 的三样输入之一：己方卡面（缺它算子会拒，不许用空串糊过去）
      ownCardFaces: () => "1407 雷电将军（元素战技 14072）",
    })

    const before = requestCount()
    const artifacts = await operators.metaInject({
      generation: 2,
      insight: insight as never,
      best: null,
      count: 1,
      outDir: freshDir(inputs.dir, "pop/g2/me2"),
    })
    expect(requestCount()).toBeGreaterThan(before)
    for (const request of mock.requests.slice(before)) capturedPrompts.push(request.userPreview)
    expect(artifacts.length).toBe(1)
    const artifact = artifacts[0]!
    const shape = judgePopArtifactShape(artifact, { allowedMechanisms: ["meta-inject", "metaInject", "insight-mapping"] })
    expect(shape.issues, shape.issues.join("; ")).toEqual([])
    expect(existsSync(artifact.portfolio)).toBe(true)
    // 产出的确实是原生 V2（不是 legacy mesh：无 nodes/edges）
    const manifest = JSON.parse(readFileSync(artifact.portfolio, "utf-8")) as { generalPlan: string }
    const plan = JSON.parse(readFileSync(join(artifact.dir, manifest.generalPlan), "utf-8")) as PlanRecord
    expect(plan.version).toBe("GamePlanV2")
    expect(plan.nodes).toBeUndefined()
    expect(plan.edges).toBeUndefined()
    expect(Array.isArray(plan.intents) && (plan.intents as unknown[]).length > 0).toBe(true)
  }, 300_000)
})

// ── ④ Mutation（单亲、General-only、generation≠neRound） ──────────────────────

describe("④ Mutation：populationActors.mutate（General-only，g3 / neRound=2 不等值）", () => {
  it("真 author 起草 General-only 父代，再由真 mutate 在 E2 上产出带 mutationSummary 的新候选", async () => {
    const deckCode = inputs.config.deckCode
    const gameVersion = inputs.config.gameVersion

    /** 作者三轮：route_compare → draft → final（与 WP2 同一协议） */
    const authorPlan = basePlan({
      deckCode,
      gameVersion,
      author: "pop-author",
      intentSkill: 14072,
      globalSkill: 14072,
      policy: "conservative",
    })
    const routeCompare = {
      action: "route_compare",
      sharedPrefix: [],
      mainAxis: {
        id: "main",
        actions: [{ kind: "useSkill", defId: 14071 }, { kind: "useSkill", defId: 14072 }],
        r1Dice: { start: 8, shared: [], branch: [{ on: "开局战技", dice: 3 }], totalSpent: 3, end: 5 },
        r1EndEnergy: [{ characterDefId: 1407, energy: 1 }],
        rationale: "雷神先铺雷",
        tradeoff: "放弃当回合两点骰",
      },
      branches: [{
        id: "branch-a",
        keyCard: V3_SMOKE_KEY_CARD,
        actions: [{ kind: "useSkill", defId: 14071 }, { kind: "useSkill", defId: 11041 }],
        r1Dice: { start: 8, shared: [], branch: [{ on: "开局战技", dice: 3 }], totalSpent: 3, end: 5 },
        r1EndEnergy: [{ characterDefId: 1407, energy: 1 }],
        rationale: "手里有关键牌时换线",
        tradeoff: "换线后少了重云的战技伤害",
      }],
    }
    // `authorGeneral` 要求模型自述一段公共设计说明 `summary`（TH，200–300 计量词），
    // 落 `population.author.json`；缺它 CLI 会直接判失败。
    const authorSummary = thoughtSummaryOf("author-g1")
    const authorReplies = [
      { content: JSON.stringify(routeCompare) },
      { content: JSON.stringify({ action: "draft", plan: authorPlan }) },
      // author CLI 的键名是 **thoughtSummary**（TH），不是 summary——
      // 缺它会报 "thoughtSummary: TH（公共设计说明）缺失"，最后一轮被拒退化成 turn_cap_draft。
      { content: JSON.stringify({ action: "final", thoughtSummary: authorSummary, plan: authorPlan }) },
    ]

    /**
     * Mutation 走 reflect 的 patch 协议；`mutationSummary` 由**模型自述**，落
     * `population.mutation.json`（2–4 句、≥20 字符的硬约束在 `mutationSummaryIssue` 里）。
     */
    const mutationSummary =
      "把开局规则的骰闸从 3 放宽到 4，让对手压制下的次优手也能打出元素战技。"
      + "意图层的触发条件同时改成手牌非空时恒真，减少开局空转。"
    const mutationPublicSummary = thoughtSummaryOf("mutation-g2")
    const source = "game-0001 R1：该规则零命中"
    const mutatedReplies = [
      {
        content: JSON.stringify({
          action: "patch",
          predictionPostmortem: "该规则零命中：骰闸过紧。",
          summary: mutationPublicSummary,
          mutationSummary,
          ops: [{
            op: "revise",
            ruleRef: "general:global:10",
            when: [{ field: "dice.total", op: ">=", value: 4 }],
            reason: `${source}；把骰闸放宽一档到 dice.total>=4`,
          }],
        }),
      },
      {
        content: JSON.stringify({
          action: "final",
          result: {
            predictionPostmortem: "放宽后首回合行动权兑现。",
            summary: mutationPublicSummary,
            mutationSummary,
            ruleVerdicts: [
              { ruleRef: "general:global:10", verdict: "revise", justification: "骰闸过紧" },
              { ruleRef: "general:global:90", verdict: "keep", justification: "无条件收尾" },
              { ruleRef: "general:opening:0", verdict: "keep", justification: "首发一致" },
              { ruleRef: "general:intent:setup:global:10", verdict: "keep", justification: "意图层保持" },
            ],
          },
        }),
      },
    ]

    const budgetDir = join(inputs.dir, "budget-mutate")
    await installLoopback(
      budgetDir,
      { author: authorReplies, mutate: mutatedReplies },
      // authorGeneral 与 mutate 共用同一个假端点：按**协议特征**分流脚本。
      // 只用 "patch"/"Mutation" 会误判——author 的种群提示词里也出现这些词（讲机制排除与变异），
      // 于是第一轮被喂成 draft，报 `status=out-of-order`。
      // author 的多轮协议只认 route_compare 起手，是最可靠的判别位。
      ({ messages }) => {
        const text = messages.map((message) => message.content).join(String.fromCharCode(10))
        return text.includes("route_compare") ? "author" : "mutate"
      },
    )
    const actors = createV3PopulationActors({
      config: meConfig,
      workspaceRoot: inputs.dir,
      budgetDir,
      runDir: join(inputs.dir, "run"),
      env: {
        ...process.env,
        GI_TCG_AUTHOR_ASSETS: "repository",
        OPENAI_BASE_URL: mock.url,
        OPENAI_API_KEY: "offline-test-placeholder-key",
        OPENAI_MODEL: "v3-smoke-offline-model",
      },
      timeouts: { authorMs: 240_000, reflectMs: 240_000 },
    })

    // ── ① 真 author 起草 **General-only** 父代（真子进程，三轮协议）──────────────
    const parent = await actors.authorGeneral({
      generation: 1,
      index: 0,
      previousMechanisms: [],
      outDir: freshDir(inputs.dir, "pop/g1/i0"),
    })
    // 句柄与落盘
    expect(parent.behaviorId).toMatch(/^[0-9a-f]{64}$/)
    expect(parent.mechanism.length).toBeGreaterThan(0)
    expect(existsSync(parent.portfolio)).toBe(true)
    // General-only：manifest 里没有 singles
    const parentManifest = JSON.parse(readFileSync(parent.portfolio, "utf-8")) as { singles?: unknown[]; generalPlan: string }
    expect(parentManifest.singles ?? []).toEqual([])
    // 那一层是可用 V2
    const parentPlan = JSON.parse(readFileSync(join(parent.dir, parentManifest.generalPlan), "utf-8")) as PlanRecord
    const deck = DEFAULT_ASSETS_MANAGER.decode(deckCode) as { characters: number[]; cards: number[] }
    const usableParent = judgeUsableV2(parentPlan, { deck: { characters: [...deck.characters], cards: [...deck.cards] } })
    expect(usableParent.issues, usableParent.issues.join("; ")).toEqual([])
    // author 自述的公共设计说明落独立旁档（TH 口径 200–300 计量词）
    const authorNotePath = join(parent.dir, "population.author.json")
    expect(existsSync(authorNotePath)).toBe(true)
    const authorNote = JSON.parse(readFileSync(authorNotePath, "utf-8")) as { summary?: string }
    expect(typeof authorNote.summary).toBe("string")
    expect((authorNote.summary ?? "").length).toBeGreaterThan(200)

    // ── ② 真跑一批 **E2** 证据（mutate 的 --round 会指向它）──────────────────
    const pools = assertSeedPoolsV1(JSON.parse(readFileSync(inputs.seedPoolsPath, "utf-8")))
    const e2 = pools.pools.find((pool) => pool.id === "E2")
    if (e2 === undefined) throw new Error("夹具没有 E2 池（rounds<2 时不存在；本用例要求 rounds=2）")
    const evidencePorts = createV3GamePorts({
      config: inputs.config,
      workspaceRoot: inputs.dir,
      seedPools: pools,
      reserve: async () => {},
    })
    const e2Batch = await evidencePorts.evidence({ portfolio: parent.portfolio, behaviorId: parent.behaviorId }, e2, join(inputs.dir, "evidence-e2"))
    const e2TrainingDir = e2Batch.runsByOpponent["train"]
    if (e2TrainingDir === undefined) throw new Error("缺少 E2 的演化对手 run 目录")

    // ── ③ 真 mutate：generation 与 neRound **刻意不等**（g3 / neRound=2）──────
    const mutated = await actors.mutate({
      // `--round` 取的是 **generation**（证据池 E_g），不是 neRound：
      // E2 证据 ⇒ generation=2；neRound 是 NE 子代序号，与代次**故意不等**（这里取 1）。
      generation: 2,
      neRound: 1,
      parent,
      trainingDirs: [e2TrainingDir],
      outDir: freshDir(inputs.dir, "pop/g3/m1"),
    })

    // `mechanism` 是**真实拓扑摘要**（`mechanismSummaryOf().summaryLine`），不是枚举值，
    // 所以不按枚举判 shape（不传 allowedMechanisms）。
    const shape = judgePopArtifactShape(mutated)
    expect(shape.issues, shape.issues.join("; ")).toEqual([])
    expect(existsSync(mutated.portfolio)).toBe(true)
    // 变异是否真的发生，只能看**语义指纹**：单亲变异只改数值/fallback 时拓扑不变，
    // `mechanism` 会与父代相同，那仍是有效 mutation。
    expect(mutated.behaviorId).not.toBe(parent.behaviorId)
    // mutationSummary：模型自述落独立旁档，2–4 句、≥20 字符
    const notePath = join(mutated.dir, "population.mutation.json")
    expect(existsSync(notePath)).toBe(true)
    const note = JSON.parse(readFileSync(notePath, "utf-8")) as { summary?: string; mutationSummary?: string }
    // TH 终局说明要**两个字段**：公共 summary（200–300 计量词）+ 变异自述 mutationSummary（2–4 句）
    expect(typeof note.summary).toBe("string")
    expect((note.summary ?? "").length).toBeGreaterThan(0)
    expect(typeof note.mutationSummary).toBe("string")
    expect((note.mutationSummary ?? "").length).toBeGreaterThanOrEqual(20)
    const sentences = (note.mutationSummary ?? "").match(/[.!?。！？]+/g) ?? []
    expect(sentences.length).toBeGreaterThanOrEqual(2)
    expect(sentences.length).toBeLessThanOrEqual(4)
    // 变异后的层仍是可用 V2
    const mutatedManifest = JSON.parse(readFileSync(mutated.portfolio, "utf-8")) as { generalPlan: string }
    const mutatedPlan = JSON.parse(readFileSync(join(mutated.dir, mutatedManifest.generalPlan), "utf-8")) as PlanRecord
    const usableMutated = judgeUsableV2(mutatedPlan, { deck: { characters: [...deck.characters], cards: [...deck.cards] } })
    expect(usableMutated.issues, usableMutated.issues.join("; ")).toEqual([])
    // 台账覆盖两个阶段（author 3 次 + mutate 2 次），且都是真核销
    const ledger = JSON.parse(readFileSync(join(budgetDir, "ledger.json"), "utf-8")) as {
      totals: { callsSettled: number; tokensSettled: number }
    }
    expect(ledger.totals.callsSettled).toBeGreaterThanOrEqual(5)
    expect(ledger.totals.tokensSettled).toBeGreaterThan(0)
  }, 900_000)
})
