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
 * 小种群臂（`v3-me-*`）的**离线验收**：判据层 + 可信输入 + 传输捕获。
 *
 * ## 本文件管什么、不管什么
 *
 * - **管**：种群算子（crossover / Mutation / ME1 MetaInsight / ME2 insight→rewrite / 定向
 *   refresh）产出物的**验收判据**——产物是否可用、候选是否互异、子代是否真来自指定父代、
 *   送进模型的提示词有没有泄漏评级/封存/对手私有信息、样本不足时是否 fail-closed、
 *   以及"产物是不是把输入复制过来的"。
 * - **不管**：算子本身。生产接口固定为 `v3-population-operators.ts`（crossover /
 *   metaInsight / metaInject）与 `v3-population-actors.ts`（mutate / authorGeneral /
 *   refreshSingles），由实现方提供；本文件不定义也不复制那些端口。
 *
 * ## 为什么判据跑在**真产物**上
 *
 * 判据全在这里 `expect(...)` 实际调用（无 `todo` / `skip`），输入来自**真 CLI 子进程**经
 * **真 loopback 假端点**跑出的产物（`v3-mock-llm.ts`），不是手写 JSON。因此：
 * - "可用 V2"是对真实模型输出过的 `GamePlanV2` 做的判定；
 * - "互异/父来源"用的是真实 `planId` 与真实 lineage；
 * - "无泄漏"是对**实际发出的提示词**做的判定（传输层捕获，不是读设计文档）。
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { BudgetLedger } from "./v3-budget.js"
import { createV3Actors } from "./v3-actors.js"
import { createV3GamePorts } from "./v3-games-ports.js"
import { createV3PopulationOperators } from "./v3-population-operators.js"
import { startMockLlm, type MockLlm, type ScriptedReply } from "./v3-mock-llm.js"
import { assertSeedPoolsV1 } from "../seed-pools.js"
import { computePlanId, type PlanIdInput } from "../validate.js"
import type { PlanValidationContext } from "../validate.js"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import {
  auditFreshOutputDirectory,
  dedupeLeakage,
  judgeCandidateDistinctness,
  judgeParentProvenance,
  judgePopArtifactShape,
  judgePopulationLeakage,
  judgePopulationSample,
  judgeUsableV2,
} from "./v3-population-acceptance.js"
import { buildV3SmokeInputs, V3_SMOKE_KEY_CARD, type V3SmokeInputs } from "../../../../scripts/ops/v3-smoke-inputs.js"

// ── 脚本化 assistant 消息（与 WP2 同形，但每层顺序独立） ────────────────────────

const SKILL_ID = 14072

function routeCompareReply(): ScriptedReply {
  const axis = (id: string, keyCard: number | null, second: number) => ({
    id,
    ...(keyCard !== null ? { keyCard } : {}),
    actions: [{ kind: "useSkill", defId: 14071 }, { kind: "useSkill", defId: second }],
    r1Dice: { start: 8, shared: [], branch: [{ on: "开局战技", dice: 3 }], totalSpent: 3, end: 5 },
    r1EndEnergy: [{ characterDefId: 1407, energy: 1 }],
    rationale: `轴 ${id}：雷神先铺雷`,
    tradeoff: `轴 ${id}：放弃当回合两点骰`,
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

function planCommandReply(input: {
  action: "draft" | "final"
  deckCode: string
  gameVersion: string
  inheritGeneralOpening?: boolean
}): ScriptedReply {
  const body = {
    version: "GamePlanV2",
    parentPlanId: null,
    createdAt: "2026-12-05T00:00:00.000Z",
    author: "v3-population-test",
    context: { deckCode: input.deckCode, opponent: { kind: "unknown_deck" }, gameVersion: input.gameVersion },
    predictions: { winRateEstimate: 0.5, expectedRounds: 4, confidence: 0.3, keyThreats: [] },
    opening: input.inheritGeneralOpening === true
      ? { chooseActive: [], mulligan: [], reroll: [] }
      : { chooseActive: [{ characterDefId: 1407, reason: "雷神首发" }], mulligan: [], reroll: [] },
    phases: [],
    rules: [
      {
        priority: 10,
        when: [{ field: "dice.total", op: ">=", value: 3 }],
        then: { action_case: "useSkill", skill_def_id: SKILL_ID },
        reason: "开局雷神战技",
      },
      { priority: 90, when: [], then: { action_case: "declareEnd" }, reason: "收尾" },
    ],
    fallback: { policy: "conservative" },
    // 种群判据要求"可用 V2"带非空 intents：这里给一条真实局部规则（空壳会被拒）
    intents: [{
      id: "setup",
      entry_priority: 1000,
      rules: [{
        priority: 10,
        when: [{ field: "self.active.defId", op: "==", value: 1407 }],
        then: { action_case: "useSkill", skill_def_id: SKILL_ID },
        reason: "雷神在场时先开战技（意图层）",
      }],
    }],
  }
  return { content: JSON.stringify({ action: input.action, plan: { ...body, planId: computePlanId(body as never) } }) }
}

function stageScript(inheritGeneralOpening: boolean): ScriptedReply[] {
  const base = {
    deckCode: "",
    gameVersion: "",
    inheritGeneralOpening,
  }
  return [
    routeCompareReply(),
    { ...planCommandReply({ ...base, action: "draft" }) },
    { ...planCommandReply({ ...base, action: "final" }) },
  ]
}

/** reflect 的一轮 patch（规则键必须带层前缀） */
function patchReply(priority: number, dice: number): ScriptedReply {
  return {
    content: JSON.stringify({
      action: "patch",
      predictionPostmortem: "该规则零命中：骰闸过紧。",
      ops: [{
        op: "revise",
        ruleRef: `general:global:${priority}`,
        when: [{ field: "dice.total", op: ">=", value: dice }],
        reason: `perRuleHits=0：放宽骰闸到 dice.total>=${dice}`,
      }],
    }),
  }
}

function finalReply(): ScriptedReply {
  return {
    content: JSON.stringify({
      action: "final",
      result: {
        predictionPostmortem: "放宽后首回合行动权兑现。",
        // 覆盖全部 in-scope 规则（含 opening 与各 Single 层），否则会退化成 turn_cap_draft
        ruleVerdicts: [
          { ruleRef: "general:global:10", verdict: "revise", justification: "骰闸过紧" },
          { ruleRef: "general:global:90", verdict: "keep", justification: "无条件收尾" },
          { ruleRef: "general:opening:0", verdict: "keep", justification: "首发一致" },
          { ruleRef: "single:train:global:10", verdict: "keep", justification: "继承 General" },
          { ruleRef: "single:train:global:90", verdict: "keep", justification: "保持" },
          // 计划带 intents ⇒ intent 层局部规则也属于 in-scope，必须给 verdict，
          // 否则 `scoped ruleVerdicts coverage is missing …` 会弹回 final
          { ruleRef: "general:intent:setup:global:10", verdict: "keep", justification: "雷神在场才开战技，语义正确" },
          { ruleRef: "single:train:intent:setup:global:10", verdict: "keep", justification: "Single 层继承同一意图" },
        ],
      },
    }),
  }
}

// ── 夹具 ──────────────────────────────────────────────────────────────────────

let root = ""
let inputs: V3SmokeInputs
let mocks: MockLlm[] = []
/** 真 author 产物 */
let authored: { portfolio: string; behaviorId: string } | null = null
/** 真 reflect 产物 */
let revised: { portfolio: string; behaviorId: string } | null = null
/** author 阶段实际发出的提示词（传输层捕获） */
const authorPrompts: string[] = []

function planValidationContextOf(): PlanValidationContext {
  const deck = DEFAULT_ASSETS_MANAGER.decode(inputs.config.deckCode) as { characters: number[]; cards: number[] }
  return { deck: { characters: [...deck.characters], cards: [...deck.cards] } }
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "v3-pop-"))
  inputs = await buildV3SmokeInputs({
    outRoot: root,
    runId: "pop",
    rounds: 1,
    gamesPerOpponentPerRound: 2,
    // 种群判据要可复现：钉死确定性种子，不用 fresh 随机熵
    deterministicSeed: "wp3-population-1",
  })

  const budgetDir = join(inputs.dir, "budget")
  await BudgetLedger.init({ dir: budgetDir, maxCalls: 24, maxGames: 32, maxTokens: 4_000_000 })
  const mock = await startMockLlm({
    replies: {
      general: stageScript(false).map((reply, index) => {
        // 注入真实 deckCode / gameVersion（脚本里留空，这里补齐）
        const parsed = JSON.parse(reply.content) as Record<string, unknown>
        const plan = (parsed.plan ?? null) as Record<string, unknown> | null
        if (plan !== null) {
          plan.context = { ...(plan.context as object), deckCode: inputs.config.deckCode, gameVersion: inputs.config.gameVersion }
        }
        return { ...reply, content: JSON.stringify(parsed) }
      }),
      single: stageScript(true).map((reply) => {
        const parsed = JSON.parse(reply.content) as Record<string, unknown>
        const plan = (parsed.plan ?? null) as Record<string, unknown> | null
        if (plan !== null) {
          plan.context = { ...(plan.context as object), deckCode: inputs.config.deckCode, gameVersion: inputs.config.gameVersion }
        }
        return { ...reply, content: JSON.stringify(parsed) }
      }),
    },
    sessionKeyOf: ({ messages }) => {
      const firstUser = messages.find((message) => message.role === "user")?.content ?? ""
      return firstUser.includes("# Opponent deck (known,") ? "single" : "general"
    },
  })
  mocks.push(mock)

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
  authored = await actors.author()
  // 传输层捕获：把实际发出的 system+user 正文留档（供泄漏判定用）
  for (const request of mock.requests) authorPrompts.push(request.userPreview)

  const revisedMock = await startMockLlm({
    // 两层各一轮 patch：第一轮改规则，第二轮收尾（final 才能落 portfolio.r1.json）
    replies: { reflect: [patchReply(10, 5), finalReply()] },
    sessionKeyOf: () => "reflect",
  })
  mocks.push(revisedMock)
  const reflectActors = createV3Actors({
    config: inputs.config,
    workspaceRoot: inputs.dir,
    budgetDir: join(inputs.dir, "budget-reflect"),
    runDir: join(inputs.dir, "run"),
    env: {
      ...process.env,
      GI_TCG_AUTHOR_ASSETS: "repository",
      OPENAI_BASE_URL: revisedMock.url,
      OPENAI_API_KEY: "offline-test-placeholder-key",
      OPENAI_MODEL: "v3-smoke-offline-model",
    },
    timeouts: { authorMs: 240_000, rewriteMs: 240_000, reflectMs: 240_000 },
  })
  await BudgetLedger.init({ dir: join(inputs.dir, "budget-reflect"), maxCalls: 24, maxGames: 32, maxTokens: 4_000_000 })
  // `--round 0` 的证据池是 **E0**（`reflectEvidenceSeedsOf(pools, 0)`）。refuse 不接受空目录：
  // 必须先真跑一批证据，`summary.seedPool.poolId` 与逐局 `perGame[].seedPool` 都要对得上。
  const pools = assertSeedPoolsV1(JSON.parse(readFileSync(inputs.seedPoolsPath, "utf-8")))
  const e1 = pools.pools.find((pool) => pool.id === "E1")!
  const evidencePorts = createV3GamePorts({
    config: inputs.config,
    workspaceRoot: inputs.dir,
    seedPools: pools,
    reserve: async () => {},
  })
  const e1Batch = await evidencePorts.evidence(authored, e1, join(inputs.dir, "evidence-r1"))
  const trainingDir = e1Batch.runsByOpponent["train"]
  if (trainingDir === undefined) throw new Error("缺少演化对手的 run 目录")
  revised = await reflectActors.revise({
    parent: authored,
    path: "fast",
    round: 1,
    trainingDirs: [trainingDir],
    outDir: join(inputs.dir, "revised", "proposal"),
  })
}, 900_000)

afterAll(async () => {
  for (const mock of mocks) await mock.close()
  if (root !== "" && process.env.KEEP_V3_OFFLINE_ARTIFACTS !== "1") rmSync(root, { recursive: true, force: true })
})

// ── ① 可信输入 ────────────────────────────────────────────────────────────────

describe("可信输入（种群臂的冻结前提）", () => {
  it("种子池合法，且确定性种子下四池互不重叠", () => {
    const pools = assertSeedPoolsV1(JSON.parse(readFileSync(inputs.seedPoolsPath, "utf-8")))
    // E1 与 V0 是轮换对，必须逐字节相同；其余两两不相交
    const e1 = pools.pools.find((pool) => pool.id === "E1")!
    const v0 = pools.pools.find((pool) => pool.id === "V0")!
    expect(e1.rawSeeds).toEqual(v0.rawSeeds)
    const evidenceAndOthers = pools.pools.filter((pool) => pool.id !== "E1" && pool.id !== "V0")
    const allSeeds = evidenceAndOthers.flatMap((pool) => [...pool.rawSeeds])
    expect(new Set(allSeeds).size).toBe(allSeeds.length)
  })

  it("确定性种子可复现：同 deterministicSeed 两次构造得到同一批 raw seed", async () => {
    const again = await buildV3SmokeInputs({
      outRoot: join(root, "repro"),
      runId: "pop2",
      rounds: 1,
      gamesPerOpponentPerRound: 2,
      deterministicSeed: "wp3-population-1",
    })
    const a = assertSeedPoolsV1(JSON.parse(readFileSync(inputs.seedPoolsPath, "utf-8")))
    const b = assertSeedPoolsV1(JSON.parse(readFileSync(again.seedPoolsPath, "utf-8")))
    expect(b.pools.map((pool) => [pool.id, pool.rawSeeds])).toEqual(a.pools.map((pool) => [pool.id, pool.rawSeeds]))
  }, 120_000)
})

// ── ② 传输捕获 + 无泄漏 ───────────────────────────────────────────────────────

describe("传输捕获与信息隔离", () => {
  it("真 loopback 驱动并捕获到实际提示词（不是读文档推断）", () => {
    expect(authored).not.toBeNull()
    const mock = mocks[0]!
    expect(mock.requests.length).toBeGreaterThanOrEqual(2)
    expect(mock.rejectedPathCount).toBe(0)
    for (const request of mock.requests) expect(request.systemChars).toBeGreaterThan(1000)
    expect(authorPrompts.length).toBe(mock.requests.length)
  })

  it("提示词里没有评级池/封存池的 id 与 raw seed，也没有 oracle 旁档名", () => {
    const pools = assertSeedPoolsV1(JSON.parse(readFileSync(inputs.seedPoolsPath, "utf-8")))
    const surface = { prompts: authorPrompts }
    const findings = dedupeLeakage(judgePopulationLeakage(surface, { seedPools: pools }))
    expect(findings).toEqual([])
  })

  it("判据本身有效：故意塞入 V1 的 seed 与 plan_eval 名会被判为泄漏", () => {
    const pools = assertSeedPoolsV1(JSON.parse(readFileSync(inputs.seedPoolsPath, "utf-8")))
    const v1 = pools.pools.find((pool) => pool.id === "V1")!
    const planted = `评级池 ${v1.id} 的 seed 是 ${v1.rawSeeds[0]}，旁档 plan_eval_summary.json`
    const findings = dedupeLeakage(judgePopulationLeakage({ prompts: [planted] }, { seedPools: pools }))
    expect(findings.map((finding) => finding.kind).sort()).toEqual(["oracle-artifact", "pool-id", "raw-seed"])
  })
})

// ── ③ 产物可用（真模型输出 → 可用 V2） ────────────────────────────────────────

describe("产物可用性", () => {
  it("真 author 产出的 General 与 Single 都是可用 V2（过生产校验器且 intents 非空）", () => {
    expect(authored).not.toBeNull()
    const ctx = planValidationContextOf()
    const general = JSON.parse(readFileSync(join(inputs.dir, "run", "author", "plans", "general.r0.json"), "utf-8")) as unknown
    const single = JSON.parse(readFileSync(join(inputs.dir, "run", "author", "plans", "single.train.r0.json"), "utf-8")) as unknown
    for (const [label, plan] of [["general", general], ["single:train", single]] as const) {
      const verdict = judgeUsableV2(plan, ctx)
      expect(verdict.issues, `${label}: ${verdict.issues.join("; ")}`).toEqual([])
      expect(verdict.ok).toBe(true)
    }
  })

  it("判据会拒掉冒牌 V2：intents 为空 / version 不对 / 校验不过都判不可用", () => {
    const ctx = planValidationContextOf()
    const good = JSON.parse(readFileSync(join(inputs.dir, "run", "author", "plans", "general.r0.json"), "utf-8")) as Record<string, unknown>
    // ① intents 置空
    const noIntents = { ...good, intents: [] }
    expect(judgeUsableV2(noIntents, ctx).ok).toBe(false)
    // ② version 换成 V1
    const asV1 = { ...good, version: "GamePlanV1" }
    expect(judgeUsableV2(asV1, ctx).ok).toBe(false)
    // ③ 结构破坏（rules 不是数组）
    expect(judgeUsableV2({ ...good, rules: "nope" }, ctx).ok).toBe(false)
    // ④ 非对象
    expect(judgeUsableV2(null, ctx).ok).toBe(false)
  })
})

// ── ④ 候选互异 ────────────────────────────────────────────────────────────────

describe("候选互异（多候选不得退化）", () => {
  it("真实 General 与 Single 的 planId 互异，构成两个不同候选", () => {
    const generalId = (JSON.parse(readFileSync(join(inputs.dir, "run", "author", "plans", "general.r0.json"), "utf-8")) as { planId: string }).planId
    const singleId = (JSON.parse(readFileSync(join(inputs.dir, "run", "author", "plans", "single.train.r0.json"), "utf-8")) as { planId: string }).planId
    const verdict = judgeCandidateDistinctness([{ planId: generalId }, { planId: singleId }])
    expect(verdict.ok).toBe(true)
    expect(verdict.distinct).toBe(2)
    expect(verdict.total).toBe(2)
  })

  it("同一个体复制 N 份会被判为退化", () => {
    const verdict = judgeCandidateDistinctness([{ planId: "abc" }, { planId: "abc" }, { planId: "abc" }], 2)
    expect(verdict.ok).toBe(false)
    expect(verdict.distinct).toBe(1)
    expect(verdict.total).toBe(3)
    expect(verdict.issues.join(" ")).toContain("退化为同一行为的复制")
  })

  it("候选数不足也会被判失败并给出读数", () => {
    const verdict = judgeCandidateDistinctness([{ planId: "only" }], 2)
    expect(verdict.ok).toBe(false)
    expect(verdict.issues.join(" ")).toContain("不足以构成对照")
  })
})

// ── ⑤ 父来源 ──────────────────────────────────────────────────────────────────

describe("父来源（子代必须真来自指定父代）", () => {
  it("真 reflect 子代的 parentPlanId 命中父代且 planId 变化", () => {
    expect(authored).not.toBeNull()
    expect(revised).not.toBeNull()
    const parentPlan = JSON.parse(readFileSync(join(inputs.dir, "run", "author", "plans", "general.r0.json"), "utf-8")) as { planId: string }
    const childPlan = JSON.parse(readFileSync(join(inputs.dir, "revised", "proposal", "plans", "general.r1.json"), "utf-8")) as { planId: string; parentPlanId?: string }
    const verdict = judgeParentProvenance({
      declaredParentIds: childPlan.parentPlanId !== undefined ? [childPlan.parentPlanId] : [],
      expectedParentIds: [parentPlan.planId],
      childPlanId: childPlan.planId,
    })
    expect(verdict.ok, verdict.issues.join("; ")).toBe(true)
  })

  it("判据会拒掉「来自别的血统」与「原样回吐父代」", () => {
    // 别的血统
    const foreign = judgeParentProvenance({
      declaredParentIds: ["deadbeef0000"],
      expectedParentIds: ["parent-a"],
      childPlanId: "child-x",
    })
    expect(foreign.ok).toBe(false)
    expect(foreign.issues.join(" ")).toContain("不相交")
    // 无声明
    const orphan = judgeParentProvenance({ declaredParentIds: [], expectedParentIds: ["parent-a"], childPlanId: "child-x" })
    expect(orphan.ok).toBe(false)
    expect(orphan.issues.join(" ")).toContain("没有声明任何父代来源")
    // 原样回吐
    const copied = judgeParentProvenance({ declaredParentIds: ["parent-a"], expectedParentIds: ["parent-a"], childPlanId: "parent-a" })
    expect(copied.ok).toBe(false)
    expect(copied.issues.join(" ")).toContain("原样回吐")
  })
})

// ── ⑥ 禁止用输入冒充算子产物 ──────────────────────────────────────────────────

describe("fresh 目录纪律（禁止注入输入冒充算子）", () => {
  it("真 reflect 产出的 plans/ 不是输入的逐字节复制", () => {
    const inputGeneral = readFileSync(join(inputs.dir, "run", "author", "plans", "general.r0.json"), "utf-8")
    const inputSingle = readFileSync(join(inputs.dir, "run", "author", "plans", "single.train.r0.json"), "utf-8")
    const audit = auditFreshOutputDirectory({
      outDir: join(inputs.dir, "revised", "proposal"),
      inputFileBytes: [inputGeneral, inputSingle],
    })
    expect(audit.issues, audit.issues.join("; ")).toEqual([])
    expect(audit.ok).toBe(true)
  })

  it("判据会拒掉「整目录都是输入复制」的假产物", () => {
    const inputGeneral = readFileSync(join(inputs.dir, "run", "author", "plans", "general.r0.json"), "utf-8")
    const audit = auditFreshOutputDirectory({
      // 直接拿 author 的输出目录当"算子产物目录"，并把 author 的两份计划当输入：
      // 这正是"把输入复制成产物"的形状
      outDir: join(inputs.dir, "run", "author"),
      inputFileBytes: [inputGeneral, readFileSync(join(inputs.dir, "run", "author", "plans", "single.train.r0.json"), "utf-8")],
    })
    expect(audit.ok).toBe(false)
    expect(audit.issues.join(" ")).toContain("输入复制")
  })

  it("缺 plans/ 或 plans/ 为空都判失败（算子没有产出）", () => {
    const audit = auditFreshOutputDirectory({ outDir: join(inputs.dir, "does-not-exist"), inputFileBytes: [] })
    expect(audit.ok).toBe(false)
    expect(audit.issues.join(" ")).toContain("plans/")
  })
})

// ── ⑦ 样本不足即拒 ────────────────────────────────────────────────────────────

describe("样本纪律（不足即 fail-closed）", () => {
  it("配对数低于快筛下限 ⇒ 这一代不出线", () => {
    const verdict = judgePopulationSample([{ diff: 1 }], { minScreenPairs: 4, minConfirmPairs: 16 })
    expect(verdict.status).toBe("fail-closed")
    expect(verdict.pairs).toBe(1)
    expect(verdict.reason).toContain("不出线")
  })

  it("只有快筛样本 ⇒ 可进下一阶段但不得定序", () => {
    const samples = Array.from({ length: 8 }, () => ({ diff: 1 }))
    const verdict = judgePopulationSample(samples, { minScreenPairs: 4, minConfirmPairs: 16 })
    expect(verdict.status).toBe("screen-only")
    expect(verdict.meanDiff).toBe(1)
    expect(verdict.reason).toContain("不得据此定序")
  })

  it("样本达标 ⇒ confirmed，并给出差分读数", () => {
    const samples = [...Array.from({ length: 8 }, () => ({ diff: 1 })), ...Array.from({ length: 8 }, () => ({ diff: 0 }))]
    const verdict = judgePopulationSample(samples, { minScreenPairs: 4, minConfirmPairs: 16 })
    expect(verdict.status).toBe("confirmed")
    expect(verdict.pairs).toBe(16)
    expect(verdict.meanDiff).toBeCloseTo(0.5, 10)
    expect(verdict.reason).toContain("可定序")
  })

  it("非法下限直接抛（不静默取 0）", () => {
    expect(() => judgePopulationSample([], { minConfirmPairs: 0 })).toThrow(/≥1 的整数/)
  })
})

// ── ⑧ 调度产物形状（与实现方约定的 V3PopArtifact） ─────────────────────────────

describe("调度产物形状（V3PopArtifact）", () => {
  const MECHANISMS = ["crossover", "mutation", "meta-inject", "refresh-singles", "author-general"] as const

  it("真实 author 产物能拼成合法句柄（dir/portfolio/behaviorId/mechanism 齐备）", () => {
    expect(authored).not.toBeNull()
    const verdict = judgePopArtifactShape({
      dir: join(inputs.dir, "run", "author"),
      portfolio: authored!.portfolio,
      behaviorId: authored!.behaviorId,
      mechanism: "author-general",
    }, { allowedMechanisms: MECHANISMS })
    expect(verdict.issues, verdict.issues.join("; ")).toEqual([])
    expect(verdict.ok).toBe(true)
  })

  it("缺字段 / behaviorId 不是 sha256 / mechanism 越界 都被拒", () => {
    // 缺 portfolio
    expect(judgePopArtifactShape({ dir: "d", behaviorId: "a".repeat(64), mechanism: "crossover" }).ok).toBe(false)
    // behaviorId 形态错
    expect(judgePopArtifactShape({
      dir: "d", portfolio: "p", behaviorId: "not-a-hash", mechanism: "crossover",
    }).ok).toBe(false)
    // mechanism 越界（给了闭集时才判）
    const outOfSet = judgePopArtifactShape({
      dir: "d", portfolio: "p", behaviorId: "a".repeat(64), mechanism: "made-up",
    }, { allowedMechanisms: MECHANISMS })
    expect(outOfSet.ok).toBe(false)
    expect(outOfSet.issues.join(" ")).toContain("不在闭集")
    // 非对象
    expect(judgePopArtifactShape(null).ok).toBe(false)
  })
})

// ── ⑨ 真实算子：调度面 → 真产物（经 loopback 假端点） ─────────────────────────

describe("真实种群算子（createV3PopulationOperators 经 loopback）", () => {
  it("metaInsight：真提示词捕获、无 V/H 泄漏、返回严格 MetaInsight（非树）", async () => {
    const pools = assertSeedPoolsV1(JSON.parse(readFileSync(inputs.seedPoolsPath, "utf-8")))
    const requests: { system: string; user: string }[] = []
    const insight = {
      schema: "v3-meta-insight/1",
      convergence: "steady-improvement",
      strongComponents: ["雷电将军元素战技开局的充能节奏稳定"],
      blindSpots: ["尾盘剩骰未转化为行动权"],
      directions: [{
        id: "dir-1",
        name: "开局提前铺雷",
        rationale: "R1 就把雷附着挂上，爆发窗口前移一回合",
        changes: ["把 opening.chooseActive 改为 1407", "把首条规则的条件放宽到 dice.total>=3"],
      }],
      // `publicSummary` 有 120 字下限（要求写"公开设计说明"，不是复述内部推理）
      publicSummary: "本代收敛判断为稳步改进：雷电将军元素战技的开局节奏已经把 R1 的充能线稳定下来，"
        + "两个候选在首回合末的能量与手牌留存上差异不大；主要盲区集中在尾盘，剩余骰子没有转化成行动权，"
        + "下一轮应优先调整收尾规则与调和配比，而不是继续微调开局阈值的细枝末节。",
    }
    const operators = createV3PopulationOperators({
      config: { ...inputs.config, arm: "v3-me-mental", population: { n0: 4, npop: 3, k: 3, neRounds: 2, meRounds: 1, pcStart: 0.7, pcEnd: 0.5 } },
      llm: async (request) => {
        requests.push({ system: request.system, user: request.user })
        return { content: JSON.stringify(insight) }
      },
    })

    const result = await operators.metaInsightRaw({ compressedHistory: "候选 A：R1 满能率高；候选 B：中残局更稳。" })
    // 真实调用发生了：提示词被捕获且足够长（不是空壳）
    expect(requests.length).toBeGreaterThanOrEqual(1)
    expect(requests[0]!.system.length).toBeGreaterThan(500)
    // 无 V/H 泄漏（判据作用于**实际发出**的提示词）
    const findings = dedupeLeakage(judgePopulationLeakage({
      prompts: requests.map((request) => `${request.system}\n${request.user}`),
    }, { seedPools: pools }))
    expect(findings).toEqual([])
    // ME1 只诊断不写树：返回结构与 schema 正确
    expect(result.schema).toBe("v3-meta-insight/1")
    expect(result.directions.length).toBeGreaterThanOrEqual(1)
    expect(result.convergence).toBe("steady-improvement")
  }, 120_000)
})
