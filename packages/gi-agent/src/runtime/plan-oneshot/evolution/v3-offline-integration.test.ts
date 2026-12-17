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
 * V3 演化管线**离线端到端**集成测试（不含任何真实网络/LLM 出网）。
 *
 * ## 被测的是生产链路，不是替身
 *
 * 本文件把真实链路串起来：
 *
 * ```
 *   plan:author 子进程 ──┐
 *        (真实 CLI)      │  HTTP 只到 127.0.0.1 假端点（脚本化 assistant 消息）
 *   plan:batch / runV3Games（真实引擎，真打对局）
 *        ↓
 *   metrics（真实 readV3MetricEvidence + 真实 PlanMetricV1 求值）
 *        ↓
 *   plan:reflect 子进程 / plan:rewrite 子进程（真实 CLI）
 *        ↓
 *   judgeV3Gate（真实采纳闸）
 * ```
 *
 * **切面只在传输层**：`v3-actors.ts` 的 `spawnV3Command` 照常起子进程，子进程照常读
 * `OPENAI_BASE_URL` 走真实 `chatCompletion`，只是 base URL 指向 `v3-mock-llm.ts` 的
 * loopback 假端点。因此"解析模型输出 → 校验 → 落盘 → 装载 → 批跑 → 读数 → 闸"全部是
 * 生产代码；**没有任何一步**把最终产物直接塞进输出目录。
 *
 * ## 为什么这不是"假装"
 *
 * 四条机械保证（都有断言）：
 * 1. 假端点只绑 `127.0.0.1:0`，非 `/chat/completions` 路径计数必须为 0；
 * 2. 子进程收到的 `OPENAI_API_KEY` 恒为占位串（测试断言请求头不是生产密钥、且 env 未被
 *    真实密钥污染）；
 * 3. author/reflect/rewrite 的产物必须通过**生产装载器**（`acceptV3PortfolioArtifact`）才算
 *    通过——脚本消息只是"模型的回复内容"，产物是 CLI 自己算出来写的；
 * 4. 对局、指标、闸全部由生产实现计算，测试只断言读数。
 *
 * ## 10 元 gate 与 loopback 的隔离（单独用例机械证明）
 *
 * `v3-budget.ts` 的 `parseBudgetEndpoint` 把 `http://` 判为 insecure，而 `reserveCall` 在
 * `maxCny !== null || allowedEndpointHosts.length > 0` 时强制 secure。所以：
 * - 配了 `maxCny: 10` 的实战 policy **打不到** loopback 假端点（`endpoint-insecure`）；
 * - 离线只能配 caps（games / calls / tokens）。
 *
 * 这一点在 `"隔离"` 分组里用真实台账断言，而不是靠注释约定。
 */

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { BudgetLedger, BudgetConfigWideningError } from "./v3-budget.js"
import { judgeV3Gate, V3_GATE_DEFAULTS } from "./v3-gate.js"
import { createV3Actors } from "./v3-actors.js"
import { createV3GamePorts } from "./v3-games-ports.js"
import { runV3Cycle } from "./v3-cycle.js"
import { startMockLlm, type MockLlm, type ScriptedReply } from "./v3-mock-llm.js"
import { validateV3Config, v3GameCostBreakdownOf } from "./v3-config.js"
import { assertSeedPoolsV1, validateSeedPoolsV1 } from "../seed-pools.js"
import { validatePlanMetricSet } from "../metric-plan.js"
import { computePlanId } from "../validate.js"
import { acceptV3PortfolioArtifact } from "./v3-actors.js"
import { readV3MetricEvidence } from "./v3-evidence.js"
import { buildV3SmokeInputs, V3_SMOKE_KEY_CARD, type V3SmokeInputs } from "../../../../scripts/ops/v3-smoke-inputs.js"

// ── 脚本化 assistant 消息 ──────────────────────────────────────────────────────

/**
 * author 的 `route_compare` V3 条件多轴声明。
 *
 * 形状来自 `cli/v2-route-compare.ts` 的 `validateRouteCompareV3Command`：主轴 + ≥1 条关键牌
 * 分支，**动作线必须互不相同**（否则"叉"是空的），共用前手在每条轴上骰数一致。
 *
 * 具体动作取自本副牌（申鹤 1107 / 雷电将军 1407 / 重云 1104）的普攻身份，因此
 * `action-ref-provenance.ts` 的技能来源判据能过。
 */
function routeCompareV3Reply(): ScriptedReply {
  const axis = (id: string, keyCard: number | null, secondSkill: string) => ({
    id,
    ...(keyCard !== null ? { keyCard } : {}),
    actions: [
      { kind: "useSkill", defId: 14071 },
      { kind: "useSkill", defId: Number(secondSkill) },
    ],
    r1Dice: {
      start: 8,
      shared: [],
      branch: [{ on: "开局战技", dice: 3 }],
      totalSpent: 3,
      end: 5,
    },
    r1EndEnergy: [{ characterDefId: 1407, energy: 1 }],
    rationale: `轴 ${id}：先用雷电将军战技铺雷元素`,
    tradeoff: `轴 ${id} 放弃当回合的 2 点骰子用于后续预留`,
  })
  return {
    content: JSON.stringify({
      action: "route_compare",
      sharedPrefix: [],
      mainAxis: axis("main", null, "14072"),
      branches: [axis("branch-a", V3_SMOKE_KEY_CARD, "11041")],
    }),
  }
}

/**
 * 一轮 `draft` / `final` 命令（`--evolution-v3` 的计划必须装在命令信封里）。
 *
 * 为什么不是裸计划：author 的 agentic 路径只认 `{"action":"draft"|"final","plan":…}`。
 * 裸计划会被 `planStructureMismatch`/`prepareCandidate` 判为协议错误并**烧掉一轮**；
 * 而 `--turns 3` 的三轮正好是 route_compare → draft → final，烧掉任何一轮都会让
 * 第三轮拿不到可采纳的 final（`turncap-salvage` 会把主产物删掉）。
 */
function planCommandReply(input: {
  action: "draft" | "final"
  deckCode: string
  gameVersion: string
  author: string
  /**
   * Single 层：`opening.chooseActive` 必须留空以**继承** General 的首发。
   *
   * 这不是风格问题：`portfolioCrossLayerIssues({...},{evolutionV3:true})` 会把"Single 原样重述
   * General 首发"判成 blocking（原文：`chooseActive character 1407 repeats a General opening
   * entry verbatim … drop the Single entry so it inherits General's first move instead of
   * restating it`），并在 `prepareCandidate` 阶段抛错、烧掉一轮。
   */
  readonly inheritGeneralOpening?: boolean
}): ScriptedReply {
  const body = {
    version: "GamePlanV2",
    parentPlanId: null,
    createdAt: "2026-12-05T00:00:00.000Z",
    author: input.author,
    context: {
      deckCode: input.deckCode,
      // Single 层由 CLI 用 `--opponent-deck` 覆写 context.opponent；这里仍写全形状，
      // 保证同一份脚本对两层都成立
      opponent: { kind: "unknown_deck" },
      gameVersion: input.gameVersion,
    },
    predictions: { winRateEstimate: 0.5, expectedRounds: 4, confidence: 0.3, keyThreats: [] },
    opening: input.inheritGeneralOpening === true
      ? { chooseActive: [], mulligan: [], reroll: [] }
      : { chooseActive: [{ characterDefId: 1407, reason: "雷神首发铺雷" }], mulligan: [], reroll: [] },
    phases: [],
    rules: [
      {
        priority: 10,
        // R1 可执行的压力规则：`dice.total` 在首回合一定可判，满足 artifact-quality 的
        // `initial-action-unexecutable` 闸（必须有 ≥1 条非 declareEnd 且首回合可能成立的规则）
        when: [{ field: "dice.total", op: ">=", value: 3 }],
        then: { action_case: "useSkill", skill_def_id: 14072 },
        reason: "开局用雷神元素战技铺雷元素",
      },
      {
        priority: 90,
        // G3：`unknown_deck` + conservative 时全局 rules[] 必须有一条**无条件** declareEnd，
        // 且要放在数组末尾（fields-lint 的恒真闸豁免"链最后一条"）
        when: [],
        then: { action_case: "declareEnd" },
        reason: "收尾",
      },
    ],
    fallback: { policy: "conservative" },
    intents: [],
  }
  return { content: JSON.stringify({ action: input.action, plan: { ...body, planId: computePlanId(body as never) } }) }
}

// ── 测试夹具 ──────────────────────────────────────────────────────────────────

let root = ""
let inputs: V3SmokeInputs
let mocks: MockLlm[] = []
/** author 阶段落地的 r0 产物（后续 batch/metrics/gate/reflect 复用同一份） */
let authored: { portfolio: string; behaviorId: string } | null = null
let authoredBudgetDir = ""
/** 证据批（E_0 跑出来的逐局结果） */
let evidenceBatch: Awaited<ReturnType<ReturnType<typeof createV3GamePorts>["evidence"]>> | null = null

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "v3-offline-"))
  // 用**生产 fixture builder** 造输入：测试因此同时覆盖 builder 的契约
  // 显式钉住 deterministicSeed：离线协议测试要求规则命中与 CRN 配对**逐次稳定**，
  // 所以不能用 builder 的 fresh 随机熵（那是实战/独立 run 用的，且有 18 例专门覆盖）。
  inputs = await buildV3SmokeInputs({
    outRoot: root,
    runId: "r1",
    rounds: 1,
    gamesPerOpponentPerRound: 2,
    deterministicSeed: "wp2-integration-1",
  })
}, 300_000)

afterAll(async () => {
  for (const mock of mocks) await mock.close()
  // 排障用：`KEEP_V3_OFFLINE_ARTIFACTS=1` 时保留临时目录（含 harness/transcript 旁档），
  // 便于读校验器给出的逐条拒绝理由。缺省清理，避免把产物留在 tmp 里。
  if (root !== "" && process.env.KEEP_V3_OFFLINE_ARTIFACTS !== "1") rmSync(root, { recursive: true, force: true })
  else if (root !== "") process.stdout.write(`\n[v3-offline] artifacts kept at ${root}\n`)
})

// ── 1. 夹具契约 ───────────────────────────────────────────────────────────────

describe("离线夹具（scripts/ops/v3-smoke-inputs.ts）", () => {
  it("单轮预估 30 场，caps 32 场留余量，精确度为 exact", () => {
    expect(inputs.estimated.total).toBe(30)
    expect(inputs.estimated.precision).toBe("exact")
    expect(inputs.estimated.capsGames).toBe(32)
    expect(inputs.estimated.headroom).toBe(2)
    // 与生产预算门公式同源复核：(2 + 3 × 1) × 2 × 3 = 30
    const breakdown = v3GameCostBreakdownOf(inputs.config)
    expect(breakdown.total).toBe(30)
    expect(breakdown.gamesPerEvaluation).toBe(6)
    expect(breakdown.evaluations).toBe(5)
  })

  it("配置与种子池都通过生产校验器（E0 / V0=E1 / V1 / H + 轮换 r1）", () => {
    const pools = assertSeedPoolsV1(JSON.parse(readFileSync(inputs.seedPoolsPath, "utf-8")))
    expect(validateSeedPoolsV1(pools).errors).toEqual([])
    const validation = validateV3Config(inputs.config, { seedPools: pools, workspaceRoot: inputs.dir })
    expect(validation.errors).toEqual([])
    expect(validation.ok).toBe(true)
    // 轮换 E1 = V0：两侧 rawSeeds 必须完全相等
    const e1 = pools.pools.find((pool) => pool.id === "E1")!
    const v0 = pools.pools.find((pool) => pool.id === "V0")!
    expect(e1.rawSeeds).toEqual(v0.rawSeeds)
    // H 恰好一个且无代次
    expect(pools.pools.filter((pool) => pool.role === "heldout")).toHaveLength(1)
    expect(pools.pools.find((pool) => pool.role === "heldout")!.round).toBeNull()
  })

  it("指标集是合法的 plan-metric-set/1（5 条 PlanMetricV1）", () => {
    const result = validatePlanMetricSet(JSON.parse(readFileSync(inputs.metricSetPath, "utf-8")))
    expect(result.issues).toEqual([])
    expect(result.metricSet?.metrics).toHaveLength(5)
    // 关键牌不走伪造的 card-def-id 指标：它写在真实树的条件里
    expect(inputs.keyCard).toBe(V3_SMOKE_KEY_CARD)
  })

  it("3 个冻结对手：1 训练 + 2 异构 public，planId 都是内容寻址的", () => {
    expect(inputs.refs).toHaveLength(3)
    expect(new Set(inputs.refs.map((ref) => ref.deckCode)).size).toBe(3)
    const publicRefs = inputs.config.publicOpponents
    expect(publicRefs).toHaveLength(2)
    expect(new Set(publicRefs.map((opponent) => opponent.deckCode)).size).toBe(2)
    for (const ref of inputs.refs) {
      const plan = JSON.parse(readFileSync(join(inputs.dir, ref.relPath), "utf-8")) as Record<string, unknown>
      expect(plan.version).toBe("GamePlanV2")
      expect(plan.planId).toBe(ref.planId)
      // 内容寻址：planId 必须等于按内容重算的值
      expect(computePlanId(plan as never)).toBe(ref.planId)
    }
  })

  it("两份授权面严格分开：模板不含单价，Flash policy 用已核实单价且只指向官方 host", () => {
    const template = JSON.parse(readFileSync(inputs.costPolicyPath, "utf-8"))
    expect(template.maxCny).toBe(10)
    expect(template.pricing).toBeUndefined()
    const flash = JSON.parse(readFileSync(inputs.costPolicyFlashPath, "utf-8"))
    expect(flash.maxCny).toBe(10)
    expect(flash.allowedModels).toEqual(["deepseek-flash"])
    expect(flash.allowedEndpointHosts).toEqual(["api.deepseek.com"])
    expect(flash.pricing["deepseek-flash"]).toEqual({ inputCnyPerMillionTokens: 2, outputCnyPerMillionTokens: 8 })
    expect(inputs.authorization.pricingSource).toContain("api-docs.deepseek.com")
    expect(inputs.authorization.requiresHumanPricing).toBe(true)
  })

  it("新目录不覆盖：同一 runId 再来一次直接失败", async () => {
    await expect(buildV3SmokeInputs({ outRoot: root, runId: "r1" })).rejects.toThrow(/EEXIST|exist/i)
  }, 120_000)
})

// ── 2. 隔离：10 元 gate 打不到 loopback；离线只配 caps ─────────────────────────

describe("隔离（loopback mock 与限额 gate 互斥）", () => {
  it("配了 maxCny + 白名单时，台账在发请求前就以 endpoint-insecure 拒掉 http loopback", async () => {
    const dir = join(root, "budget-cny")
    const ledger = await BudgetLedger.init({
      dir,
      maxCny: 10,
      allowedModels: ["deepseek-flash"],
      allowedEndpointHosts: ["api.deepseek.com"],
      pricing: { "deepseek-flash": { inputCnyPerMillionTokens: 2, outputCnyPerMillionTokens: 8 } },
    })
    const refusal = await ledger.reserveCall({
      model: "deepseek-flash",
      endpoint: "http://127.0.0.1:9/v1",
      inputMessages: ["hello"],
      maxOutputTokens: 16,
    })
    expect(refusal.ok).toBe(false)
    if (refusal.ok) throw new Error("unreachable")
    expect(["endpoint-insecure", "endpoint-not-allowed"]).toContain(refusal.reason)
  })

  it("缺 pricing 时 maxCny 会以 pricing-missing 拒发（不猜价格）", async () => {
    const dir = join(root, "budget-nopricing")
    const ledger = await BudgetLedger.init({ dir, maxCny: 10, allowedModels: ["m"], allowedEndpointHosts: ["api.deepseek.com"] })
    const refusal = await ledger.reserveCall({ model: "m", endpoint: "https://api.deepseek.com/v1", inputMessages: ["x"], maxOutputTokens: 8 })
    expect(refusal.ok).toBe(false)
    if (refusal.ok) throw new Error("unreachable")
    expect(refusal.reason).toBe("pricing-missing")
  })

  it("离线（只配 caps）时 loopback 端点可以预留，且 caps 被真实执行", async () => {
    const dir = join(root, "budget-caps")
    const ledger = await BudgetLedger.init({ dir, maxCalls: 2, maxGames: 4, maxTokens: 1_000_000 })
    const ok = await ledger.reserveCall({ model: "v3-smoke-offline-model", endpoint: "http://127.0.0.1:1234/v1", inputMessages: ["hi"], maxOutputTokens: 32 })
    expect(ok.ok).toBe(true)
    if (!ok.ok) throw new Error("unreachable")
    await ledger.settleCall(ok.reservationId, { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 })
    const games = await ledger.reserveGames({ count: 4 })
    expect(games.ok).toBe(true)
    if (!games.ok) throw new Error("unreachable")
    await ledger.settleGames(games.reservationId, 4)
    const over = await ledger.reserveGames({ count: 1 })
    expect(over.ok).toBe(false)
    if (over.ok) throw new Error("unreachable")
    expect(over.reason).toBe("games-limit")
  })

  it("重复 init 只能收紧授权（放宽即 BudgetConfigWideningError）", async () => {
    const dir = join(root, "budget-tighten")
    await BudgetLedger.init({ dir, maxCalls: 2 })
    await expect(BudgetLedger.init({ dir, maxCalls: 10 })).rejects.toBeInstanceOf(BudgetConfigWideningError)
  })
})

// ── 3. loopback 假端点本身 ────────────────────────────────────────────────────

describe("loopback 假端点", () => {
  it("只绑 127.0.0.1、只服务 /chat/completions、按脚本回包并记录派发", async () => {
    const mock = await startMockLlm({ replies: [{ content: "pong" }, { content: "pong-2" }] })
    mocks.push(mock)
    expect(mock.url.startsWith("http://127.0.0.1:")).toBe(true)

    const ok = await fetch(`${mock.url}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer test-key-not-production" },
      body: JSON.stringify({ model: "v3-smoke-offline-model", messages: [{ role: "user", content: "ping" }] }),
    })
    expect(ok.status).toBe(200)
    const payload = (await ok.json()) as { choices: { message: { content: string } }[]; usage: { total_tokens: number } }
    expect(payload.choices[0]!.message.content).toBe("pong")
    expect(payload.usage.total_tokens).toBeGreaterThan(0)

    // 非 /chat/completions 路径必须 404 且被计数
    const bad = await fetch(`${mock.url}/v1/models`)
    expect(bad.status).toBe(404)
    expect(mock.rejectedPathCount).toBe(1)
    expect(mock.requests).toHaveLength(1)
    expect(mock.requests[0]!.model).toBe("v3-smoke-offline-model")
  })

  it("空脚本立即失败（不允许「没起来但看起来通过」）", async () => {
    // 两种空形态都必须抛：数组为空 / 命名脚本为空
    await expect(startMockLlm({ replies: [] })).rejects.toThrow(/至少一条|为空/)
    await expect(startMockLlm({ replies: { general: [] } })).rejects.toThrow(/为空/)
  })
})

// ── 4. 真实 author CLI：route_compare → GamePlanV2 → portfolio ────────────────

describe("真实 author CLI 经 loopback 假端点起草 r0", () => {
  it("子进程产出 portfolio.r0.json，且被生产装载器接受", async () => {
    // 两个起草阶段各自的 3 轮脚本：route_compare → draft → final。
    // 用 `sessionKeyOf` 显式分流（而不是靠 system 指纹猜），因为两层共用同一份 system 提示词，
    // 区别只在 user 段：General 是"Unknown: write a policy…"，Single 是"# Opponent deck (known…"。
    const stageScriptOf = (inheritGeneralOpening: boolean): ScriptedReply[] => [
      // 轮 1：条件多轴声明（必须最先提交，否则 earlyDraft 不获受理）
      routeCompareV3Reply(),
      // 轮 2：draft（通过校验后成为 lastValidDraft）
      planCommandReply({
        action: "draft",
        deckCode: inputs.config.deckCode,
        gameVersion: inputs.config.gameVersion,
        author: "v3-offline-test",
        inheritGeneralOpening,
      }),
      // 轮 3：final（只有被采纳的 final 才会落主产物；turncap-salvage 会删掉它）
      planCommandReply({
        action: "final",
        deckCode: inputs.config.deckCode,
        gameVersion: inputs.config.gameVersion,
        author: "v3-offline-test",
        inheritGeneralOpening,
      }),
    ]
    const mock = await startMockLlm({
      replies: {
        general: stageScriptOf(false),
        single: stageScriptOf(true),
      },
      sessionKeyOf: ({ messages }) => {
        const firstUser = messages.find((message) => message.role === "user")?.content ?? ""
        // Single 阶段的用户段带对手牌组；其余（General）按 general 处理
        return firstUser.includes("# Opponent deck (known,") ? "single" : "general"
      },
    })
    mocks.push(mock)

    // 预算台账：ES 阶段只配 caps（绝不配 maxCny / 白名单 —— 那会禁掉 http）
    const budgetDir = join(root, "budget-author")
    await BudgetLedger.init({ dir: budgetDir, maxCalls: 24, maxGames: 32, maxTokens: 4_000_000 })

    // 放在 workspaceRoot（= inputs.dir）**内部**：`createV3GamePorts` 会按
    // `resolve(workspaceRoot, artifact.portfolio)` 解析候选路径，产物落在 workspace 之外
    // 会让批跑端口找不到 portfolio。
    const runDir = join(inputs.dir, "run")
    const actors = createV3Actors({
      config: inputs.config,
      workspaceRoot: inputs.dir,
      budgetDir,
      runDir,
      env: {
        ...process.env,
        // 离线取数面：作者 CLI 据此走 RepositoryAuthorAssets（`packages/data/src` 的 CHS JSDoc），
        // **零网络**；不设它就会回落到需要联网拉 /data 的 DEFAULT_ASSETS_MANAGER。
        GI_TCG_AUTHOR_ASSETS: "repository",
        OPENAI_BASE_URL: mock.url,
        OPENAI_API_KEY: "offline-test-placeholder-key",
        OPENAI_MODEL: "v3-smoke-offline-model",
      },
      timeouts: { authorMs: 240_000, rewriteMs: 240_000, reflectMs: 240_000 },
    })

    const artifact = await actors.author()
    expect(artifact.portfolio).toContain("portfolio.r0.json")
    expect(artifact.behaviorId).toMatch(/^[0-9a-f]{64}$/)
    // 交给后续阶段（batch → metrics → gate）复用同一份 r0 产物
    authored = artifact
    authoredBudgetDir = budgetDir

    // 产物目录契约
    expect(existsSync(join(runDir, "author", "portfolio.r0.json"))).toBe(true)
    expect(existsSync(join(runDir, "author", "portfolio.json"))).toBe(true)
    expect(existsSync(join(runDir, "author", "plans", "general.r0.json"))).toBe(true)
    expect(existsSync(join(runDir, "author", "plans", "single.train.r0.json"))).toBe(true)

    // 生产装载器复核（这才是"被接受"的判据）
    const accepted = await acceptV3PortfolioArtifact({
      manifestPath: join(runDir, "author", "portfolio.r0.json"),
      expectedGameVersion: inputs.config.gameVersion,
    })
    expect(accepted.artifact.behaviorId).toBe(artifact.behaviorId)

    // 真实模型回路确实跑了：至少 2 次派发，且都打在 /chat/completions
    expect(mock.requests.length).toBeGreaterThanOrEqual(2)
    expect(mock.rejectedPathCount).toBe(0)
    // 请求里的模型名与密钥都不是生产凭据
    for (const request of mock.requests) expect(request.model).toBe("v3-smoke-offline-model")
  }, 600_000)
})

// ── 5. 真实批跑：CRN 两座 + 边界快照 ──────────────────────────────────────────

describe("真实批跑（runV3Games / 真引擎）", () => {
  it("E_0 上跑出 3 对手 × 1 seed × 2 座 = 6 场，trainingDirs 只含演化对手，且逐局落边界快照", async () => {
    if (authored === null) throw new Error("author 阶段未产出 artifact（前置用例未通过）")
    const pools = assertSeedPoolsV1(JSON.parse(readFileSync(inputs.seedPoolsPath, "utf-8")))
    const e0 = pools.pools.find((pool) => pool.id === "E0")!
    const reserved: number[] = []
    const ports = createV3GamePorts({
      config: inputs.config,
      workspaceRoot: inputs.dir,
      seedPools: pools,
      reserve: async (games) => { reserved.push(games) },
    })
    const batch = await ports.evidence(authored, e0, join(inputs.dir, "evidence-r0"))
    evidenceBatch = batch

    // 3 个对手 × 1 个 raw seed × 两座 = 6 场；预留发生在开跑之前
    expect(batch.matches).toBe(6)
    expect(reserved).toEqual([6])
    // 训练面只含演化对手（公共参照是评估面，不回灌）
    expect(batch.evolutionOpponentIds).toEqual(["train"])
    expect(batch.publicOpponentIds).toEqual(["pub-a", "pub-b"])
    expect(batch.trainingDirs).toEqual([batch.runsByOpponent["train"]])
    expect(batch.trainingDirs).not.toContain(batch.runsByOpponent["pub-a"])

    // 逐局真实产物：trace + 边界快照（V3 的观测面审计要求两侧都在）
    for (const dir of Object.values(batch.runsByOpponent)) {
      expect(existsSync(dir)).toBe(true)
      const games = readdirSync(dir).filter((name) => name.startsWith("game-"))
      expect(games.length).toBeGreaterThan(0)
      for (const game of games) {
        expect(existsSync(join(dir, game, "plan_trace.json"))).toBe(true)
        expect(existsSync(join(dir, game, "plan_boundary_snapshots.json"))).toBe(true)
      }
    }
    // 每个对手一行（1 seed × 两座），且座次成对
    expect(batch.pairedRows).toHaveLength(3)
    for (const row of batch.pairedRows) {
      expect(row.side0.planSide).toBe(0)
      expect(row.side1.planSide).toBe(1)
    }
    // 版本钉扎必须真的生效：summary.gameVersion 要等于 config.gameVersion，而不是回落最新的
    // CURRENT_VERSION。`gameVersion` 曾只在 `V3GamesRequest` 上声明、未传进批跑配置，
    // 导致 run 目录是 v6.6.0 而计划是 v4.0.0，reflect/rewrite 的版本闸必拒。
    for (const dir of Object.values(batch.runsByOpponent)) {
      const summary = JSON.parse(readFileSync(join(dir, "summary.json"), "utf-8")) as { gameVersion?: string }
      expect(summary.gameVersion).toBe(inputs.config.gameVersion)
    }
  }, 900_000)

  it("同产物再跑一次仍是 6 场（CRN 可复现：同 seed 同座）", async () => {
    if (authored === null) throw new Error("author 阶段未产出 artifact")
    const pools = assertSeedPoolsV1(JSON.parse(readFileSync(inputs.seedPoolsPath, "utf-8")))
    const e0 = pools.pools.find((pool) => pool.id === "E0")!
    const ports = createV3GamePorts({
      config: inputs.config,
      workspaceRoot: inputs.dir,
      seedPools: pools,
      reserve: async () => {},
    })
    const again = await ports.evidence(authored, e0, join(inputs.dir, "evidence-r0-repeat"))
    expect(again.matches).toBe(6)
    expect(new Set(again.pairedRows.map((row) => row.seed))).toEqual(
      new Set(evidenceBatch!.pairedRows.map((row) => row.seed)),
    )
  }, 900_000)
})

// ── 6. 指标：真实 PlanMetricV1 求值 ───────────────────────────────────────────

describe("指标阶段（readV3MetricEvidence + 真实 PlanMetricV1）", () => {
  it("从刚跑出的 run 目录读到逐局指标记录，状态为 measured 且带真实数值", async () => {
    if (evidenceBatch === null) throw new Error("批跑阶段未产出证据批（前置用例未通过）")
    const metricSet = validatePlanMetricSet(JSON.parse(readFileSync(inputs.metricSetPath, "utf-8")))
    if (metricSet.metricSet === undefined) throw new Error("指标集不可用")
    const pools = assertSeedPoolsV1(JSON.parse(readFileSync(inputs.seedPoolsPath, "utf-8")))

    // 审核闭集：批跑产出的逐局四元组（dir / seed / planSide / gameDir）。
    // 生产上由 auditV3Evidence 给出；这里用批跑的 pairedRows 重建同一份闭集
    // （每行的 side0/side1 各自带 gameDir，正好是 loader 报的 record.gameDir）。
    const audited: { dir: string; seed: number; planSide: 0 | 1; gameDir: string }[] = []
    for (const row of evidenceBatch.pairedRows) {
      const dir = evidenceBatch.runsByOpponent[row.opponentId]
      if (dir === undefined) continue
      for (const seat of [row.side0, row.side1]) {
        audited.push({ dir, seed: row.seed, planSide: seat.planSide, gameDir: seat.gameDir })
      }
    }
    expect(audited.length).toBe(6)

    const result = await readV3MetricEvidence({
      groups: Object.entries(evidenceBatch.runsByOpponent).map(([label, dir]) => ({ label, dir, planId: null })),
      audited,
      metrics: metricSet.metricSet.metrics,
      side: 0,
      seedPools: pools,
    })
    expect(result.errors).toEqual([])
    // 每条记录 = 一局 × 一个指标的读数（扁平结构：status / value 直接在记录上）
    expect(result.records.length).toBeGreaterThan(0)
    const measured = result.records.filter((record) => record.status === "measured")
    expect(measured.length).toBeGreaterThan(0)
    for (const record of measured) {
      expect(typeof record.value).toBe("number")
      expect(Number.isFinite(record.value)).toBe(true)
      expect(record.metricId.length).toBeGreaterThan(0)
    }
    // 5 条指标都至少被求值过一次（measured 或带明确 reason 的 unavailable）
    const seenMetrics = new Set(result.records.map((record) => record.metricId))
    expect(seenMetrics.size).toBe(5)
  }, 300_000)
})

// ── 7. 采纳闸：真实 judgeV3Gate ───────────────────────────────────────────────

describe("采纳闸（judgeV3Gate）", () => {
  it("per=2 时 evolution 合并配对 n=2 < 8 ⇒ 必然 insufficient-pairs 保父（设计行为，不是失败）", () => {
    if (evidenceBatch === null) throw new Error("批跑阶段未产出证据批")
    const pools = assertSeedPoolsV1(JSON.parse(readFileSync(inputs.seedPoolsPath, "utf-8")))
    const ports = createV3GamePorts({
      config: inputs.config,
      workspaceRoot: inputs.dir,
      seedPools: pools,
      reserve: async () => {},
    })
    // base == child（同一份产物）：compare 仍会按 (seed, seat) 产出配对，
    // 用于验证闸门的结构化输入与"样本不足必保父"的判据
    const gatePools = ports.compare(evidenceBatch, evidenceBatch)
    expect(gatePools.map((pool) => pool.kind)).toEqual(["evolution", "public-ref", "public-ref"])

    const gate = judgeV3Gate({ parentPlanId: "parent-id", childPlanId: "child-id", pools: gatePools })
    expect(gate.decision).toBe("keep-parent")
    // evolution 合并配对不足（1 seed × 2 座 = 2 < minEvolutionPairs=8）
    expect(gate.guard).toBe("insufficient-pairs")
    expect(gate.reason).toContain(String(V3_GATE_DEFAULTS.minEvolutionPairs))
    expect(gate.intermediate.usedForDecision).toBe(false)
    // 两个异构公共参照都在场
    expect(gate.publicRefs.present).toBe(2)
    expect(gate.publicRefs.required).toBe(V3_GATE_DEFAULTS.minPublicRefs)
  })

  it("零修订（planId 相同）⇒ no-op 保父，不跑任何统计", () => {
    const gate = judgeV3Gate({ parentPlanId: "same", childPlanId: "same", pools: [] })
    expect(gate.decision).toBe("keep-parent")
    expect(gate.guard).toBe("no-op")
  })

  it("公共参照少于 2 个 ⇒ missing-public-refs（下限硬夹到 ≥2）", () => {
    const pairsOf = (side: 0 | 1) => [{
      seed: 1,
      planSide: side,
      baseWinner: 1 as const,
      revisedWinner: 0 as const,
      baseRounds: 5,
      revisedRounds: 5,
    }]
    const evolutionPool = { label: "train", kind: "evolution" as const, pairs: [...pairsOf(0), ...pairsOf(1)] }
    const onePublic = { label: "pub-a", kind: "public-ref" as const, pairs: [...pairsOf(0), ...pairsOf(1)] }
    // 只给 1 个 public-ref，并把 opts 也压到 0：硬下限必须把它夹回 2
    const gate = judgeV3Gate({ parentPlanId: "a", childPlanId: "b", pools: [evolutionPool, onePublic] }, { minPublicRefs: 0 })
    expect(gate.decision).toBe("keep-parent")
    expect(gate.guard).toBe("missing-public-refs")
    expect(gate.publicRefs.required).toBe(2)
  })
})

// ── 8. 真实 reflect（快环 patch）：真子进程 + loopback 假端点 ──────────────────

describe("真实 reflect CLI（快环 patch）", () => {
  it("三轮 patch → patch → final 产出 portfolio.r1.json，且被生产装载器接受", async () => {
    if (authored === null) throw new Error("author 阶段未产出 artifact")
    const poolsForReflect = assertSeedPoolsV1(JSON.parse(readFileSync(inputs.seedPoolsPath, "utf-8")))
    // `--round 1` 读的是 **E1**（不是 E0）。V3 会核对 run 目录里 `summary.seedPool.poolId`
    // 是否等于本轮证据池，并拒绝"自证身份"的目录——所以必须先用 E1 真跑一批证据。
    const e1 = poolsForReflect.pools.find((pool) => pool.id === "E1")!
    const evidencePorts = createV3GamePorts({
      config: inputs.config,
      workspaceRoot: inputs.dir,
      seedPools: poolsForReflect,
      reserve: async () => {},
    })
    const e1Batch = await evidencePorts.evidence(authored, e1, join(inputs.dir, "evidence-r1"))
    const trainingDir = e1Batch.runsByOpponent["train"]
    if (trainingDir === undefined) throw new Error("缺少演化对手的 run 目录")

    // reflect 的 patch 协议：每轮一个命令对象。
    // ruleRef 在 portfolio 模式下**必须**带层前缀（`general:global:10`），否则被拒。
    const patchOf = (priority: number, dice: number): ScriptedReply => ({
      content: JSON.stringify({
        action: "patch",
        predictionPostmortem: "R1 里该规则从未命中：骰闸过紧，放宽一档应能吃到行动权。",
        ops: [{
          op: "revise",
          ruleRef: `general:global:${priority}`,
          when: [{ field: "dice.total", op: ">=", value: dice }],
          reason: `perRuleHits=0 且 thenMiss>0：把骰闸从更难改成 dice.total>=${dice}，让它有机会触发`,
        }],
      }),
    })
    /**
     * `final` 的 `ruleVerdicts` 必须覆盖**全部** in-scope 规则，否则被弹回
     * （原文：`scoped ruleVerdicts coverage is missing N required ruleRef(s): …`）。
     *
     * in-scope 集合 = 全局规则（`general:global:<p>`）+ General 的 opening
     * （`general:opening:0`）+ 每个 Single 层的规则（`single:<label>:global:<p>`）。
     * 覆盖不全会让最后一轮的 final 被拒、退化成 `turn_cap_draft`——那时只写
     * `plans/*.r<N>.json`，**不写** `portfolio.r<N>.json`。
     */
    const verdictsOf = (): { ruleRef: string; verdict: string; justification: string }[] => [
      { ruleRef: "general:global:10", verdict: "revise", justification: "骰闸过紧导致零命中，已放宽" },
      { ruleRef: "general:global:90", verdict: "keep", justification: "无条件 declareEnd 兜底，不改" },
      { ruleRef: "general:opening:0", verdict: "keep", justification: "首发雷神与对照声明一致" },
      { ruleRef: "single:train:global:10", verdict: "keep", justification: "Single 层继承 General 首发，本代不动" },
      { ruleRef: "single:train:global:90", verdict: "keep", justification: "Single 收尾规则保持" },
    ]
    const finalOf = (): ScriptedReply => ({
      content: JSON.stringify({
        action: "final",
        result: {
          predictionPostmortem: "放宽骰闸后首回合行动权兑现，符合预期。",
          ruleVerdicts: verdictsOf(),
        },
      }),
    })

    const mock = await startMockLlm({
      // 骰闸不得低于技能成本：14072 是 3 费雷元素战技，把 dice.total 降到 <3 会触发
      // 静态 lint 的 "suspected cost mistake"（规则在恰好达闸时打不出）。用 5→4 这类
      // 仍在成本之上的放宽，才是"合理的局部修补"。
      replies: { reflect: [patchOf(10, 5), patchOf(10, 4), finalOf()] },
      sessionKeyOf: () => "reflect",
    })
    mocks.push(mock)

    const budgetDir = join(inputs.dir, "budget-reflect")
    await BudgetLedger.init({ dir: budgetDir, maxCalls: 24, maxGames: 32, maxTokens: 4_000_000 })
    const actors = createV3Actors({
      config: inputs.config,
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
      timeouts: { authorMs: 240_000, rewriteMs: 240_000, reflectMs: 240_000 },
    })

    const child = await actors.revise({
      parent: authored!,
      path: "fast",
      round: 1,
      trainingDirs: [trainingDir],
      outDir: join(inputs.dir, "r1", "proposal"),
    })

    // 产物契约：代际 manifest + 当前指针 + 分层计划
    const outDir = join(inputs.dir, "r1", "proposal")
    expect(existsSync(join(outDir, "portfolio.r1.json"))).toBe(true)
    expect(existsSync(join(outDir, "portfolio.json"))).toBe(true)
    expect(existsSync(join(outDir, "plans", "general.r1.json"))).toBe(true)
    expect(child.behaviorId).toMatch(/^[0-9a-f]{64}$/)
    // patch 真的改了行为 ⇒ behaviorId 必须与父代不同（否则闸门会按 no-op 保父）
    expect(child.behaviorId).not.toBe(authored!.behaviorId)

    // 生产装载器复核
    const accepted = await acceptV3PortfolioArtifact({
      manifestPath: join(outDir, "portfolio.r1.json"),
      expectedGameVersion: inputs.config.gameVersion,
    })
    expect(accepted.artifact.behaviorId).toBe(child.behaviorId)

    // 真实模型回路：三轮都打到 loopback，且没有走错路径
    expect(mock.requests.length).toBe(3)
    expect(mock.rejectedPathCount).toBe(0)
  }, 900_000)
})

// ── 9. 真实 rewrite（慢环分层全量重写）：真子进程 + loopback 假端点 ──────────────

describe("真实 rewrite CLI（慢环分层重写）", () => {
  it("General 与 Single 两层各一轮 final 产出 portfolio.r1.json，且被生产装载器接受", async () => {
    if (authored === null) throw new Error("author 阶段未产出 artifact")
    const pools = assertSeedPoolsV1(JSON.parse(readFileSync(inputs.seedPoolsPath, "utf-8")))
    const e1 = pools.pools.find((pool) => pool.id === "E1")!
    const evidencePorts = createV3GamePorts({
      config: inputs.config,
      workspaceRoot: inputs.dir,
      seedPools: pools,
      reserve: async () => {},
    })
    const e1Batch = await evidencePorts.evidence(authored, e1, join(inputs.dir, "evidence-rewrite"))
    const trainingDir = e1Batch.runsByOpponent["train"]
    if (trainingDir === undefined) throw new Error("缺少演化对手的 run 目录")

    /**
     * 一轮 rewrite 的 `final` 载荷（`RewritePlanResultV1`）。
     *
     * 硬口径（来自 `rewrite-v3.ts` 与 `auditNativeV2Shape`）：
     * - `counterfactualDiagnosis` **≥2 条**，每条 5 个非空字符串；
     * - General 还必须带 `axisKind:"opening"` + `candidateOpenerDefIds` + `expectedOpeningLedger`
     *   （开局轴级反事实审计）；
     * - `revisedPlan.intents` **必须非空**（V1 形状会被 `auditNativeV2Shape` 拒），且任何层都
     *   **不得有 `script`**（`--option-sequences off` 会把它当未知键拒收）；
     * - `planId`/`context`/`predictions`/`sampling` 由 `finalizeNativeV2Plan` 覆写，模型不必给。
     */
    const rewriteReply = (targetLayer: string): ScriptedReply => {
      const isGeneral = targetLayer === "general"
      return {
        content: JSON.stringify({
          action: "final",
          result: {
            version: "RewritePlanResultV1",
            targetLayer,
            architectureSummary: "把开局改为雷神先铺雷，并把收尾条件从无条件结束改成达标后早结束。",
            counterfactualDiagnosis: [
              {
                evidenceRef: "game-0001 R1",
                observedAction: "首回合把骰子花在无关卡牌上",
                counterfactualAction: "首回合直接开雷神元素战技",
                expectedMechanismShift: "雷元素附着提前一回合，爆发提前",
                structuralChange: "替换 opening.chooseActive 与首条规则",
                ...(isGeneral
                  ? { axisKind: "opening", candidateOpenerDefIds: [1407], expectedOpeningLedger: "R1 8 骰 → 战技 3 骰 → 余 5 骰" }
                  : {}),
              },
              {
                evidenceRef: "game-0002 R2",
                observedAction: "收尾规则在达标后仍继续行动",
                counterfactualAction: "达成目标后立即 declareEnd 保留骰",
                expectedMechanismShift: "少浪费一回合的行动权",
                structuralChange: "收尾规则改为条件化",
                ...(isGeneral ? { axisKind: "opening", candidateOpenerDefIds: [1407], expectedOpeningLedger: "R2 起保有 2 骰余量" } : {}),
              },
            ],
            revisedPlan: {
              version: "GamePlanV2",
              // 意图不能是空壳：`rules: []` 且无 `next` 边会被
              // `intent "setup" is an empty shell (no local rules and no next edge)` 拒掉。
              // 给它一条本地规则（与全局规则同一 schema），即可成为真实的结构单元。
              intents: [{
                id: "setup",
                entry_priority: 1000,
                rules: [{
                  priority: 10,
                  when: [{ field: "self.active.defId", op: "==", value: 1407 }],
                  then: { action_case: "useSkill", skill_def_id: 14072 },
                  reason: "雷神在场时先开元素战技铺雷（意图层局部规则）",
                }],
              }],
              opening: isGeneral
                ? { chooseActive: [{ characterDefId: 1407, reason: "雷神首发铺雷" }], mulligan: [], reroll: [] }
                // Single 层留空以继承 General 的首发（重述会被 portfolioCrossLayerIssues 判 blocking）
                : { chooseActive: [], mulligan: [], reroll: [] },
              phases: [],
              rules: [
                {
                  priority: 10,
                  // 必须有一条 R1 可求值的非 declareEnd 规则，否则 artifact-quality 的
                  // `initial-action-unexecutable` 会把 final 判不可采纳
                  when: [{ field: "dice.total", op: ">=", value: 3 }],
                  then: { action_case: "useSkill", skill_def_id: 14072 },
                  reason: "开局雷神元素战技铺雷",
                },
                {
                  priority: 90,
                  // G3：unknown_deck + conservative 需要一条无条件 declareEnd，且放在末尾
                  when: [],
                  then: { action_case: "declareEnd" },
                  reason: "收尾（无规则覆盖时结束回合）",
                },
              ],
              fallback: { policy: "conservative" },
            },
          },
        }),
      }
    }

    const mock = await startMockLlm({
      replies: {
        general: [rewriteReply("general")],
        single: [rewriteReply("single:train")],
      },
      sessionKeyOf: ({ messages }) => {
        const firstUser = messages.find((message) => message.role === "user")?.content ?? ""
        // rewrite 的两层用 `# Target layer: …` 标题区分（author 的 `# Opponent deck (known,`
        // 标记在 rewrite 提示词里不出现）。发错层会得到
        // `result.targetLayer must be "single:train", got "general"`。
        return firstUser.includes("# Target layer: single:") ? "single" : "general"
      },
    })
    mocks.push(mock)

    const budgetDir = join(inputs.dir, "budget-rewrite")
    await BudgetLedger.init({ dir: budgetDir, maxCalls: 24, maxGames: 32, maxTokens: 4_000_000 })
    const actors = createV3Actors({
      config: inputs.config,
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
      timeouts: { authorMs: 240_000, rewriteMs: 240_000, reflectMs: 240_000 },
    })

    const child = await actors.revise({
      parent: authored,
      path: "slow",
      round: 1,
      trainingDirs: [trainingDir],
      outDir: join(inputs.dir, "r1-slow", "proposal"),
    })

    const outDir = join(inputs.dir, "r1-slow", "proposal")
    expect(existsSync(join(outDir, "portfolio.r1.json"))).toBe(true)
    expect(existsSync(join(outDir, "portfolio.json"))).toBe(true)
    expect(existsSync(join(outDir, "plans", "general.r1.json"))).toBe(true)
    expect(existsSync(join(outDir, "plans", "single.train.r1.json"))).toBe(true)
    expect(child.behaviorId).toMatch(/^[0-9a-f]{64}$/)
    expect(child.behaviorId).not.toBe(authored.behaviorId)

    const accepted = await acceptV3PortfolioArtifact({
      manifestPath: join(outDir, "portfolio.r1.json"),
      expectedGameVersion: inputs.config.gameVersion,
    })
    expect(accepted.artifact.behaviorId).toBe(child.behaviorId)

    // 两层各一次派发（General 先、Singles 后）
    expect(mock.requests.length).toBe(2)
    expect(mock.rejectedPathCount).toBe(0)
  }, 900_000)
})
