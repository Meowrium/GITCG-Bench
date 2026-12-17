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
 * WP4：Tool 臂的**慢/快环**（`plan:rewrite` / `plan:reflect --patch`）在**真批证据**上
 * 真的调用沙盒并据此修正。
 *
 * ## 与 `v3-sandbox-cli-integration.test.ts` 的分工
 *
 * 那个文件证明"沙盒 → 模型 → 修正"的因果链与协议边界；本文件补的是**有证据面**的那一半：
 *
 * | 环节 | 真实性 |
 * |---|---|
 * | 输入 | `buildV3SmokeInputs`（WP2/WP3 同一夹具），冻结池 / 指标集 / 候选全是真的 |
 * | 起草与父代 | 真 `createV3Actors().author()` 子进程（`--evolution-v3 --turns 3`） |
 * | 证据 | **真批 6 局**（3 对手 × 1 raw seed × 两座，`createV3GamePorts().evidence()`，真引擎） |
 * | 快环 | 真 `plan:reflect --patch --evolution-v3 --v3-sandbox` 子进程 |
 * | 慢环 | 真 `plan:rewrite --evolution-v3 --v3-sandbox` 子进程 |
 * | 模型 | 生产 `chatCompletion`，只把 `OPENAI_BASE_URL` 指向 loopback 端点 |
 * | 账本 | 真 `BudgetLedger`（`GI_V3_BUDGET_DIR` 注入，逐次 reserve/settle） |
 *
 * 判据刻意落在**子进程产物**上（`<out>.harness.json` 的 `stats.sandbox`、装载器接受的
 * portfolio、以及模型后续轮里出现的回注），而不是"CLI 认不认这个旗标"——旗标校验在
 * 另一个文件里，这里要的是"修复真的发生了"。
 *
 * ## 禁止面
 *
 * 不付费（只有 loopback + 离线 smoke 模型名，无 `maxCny` / 无供应商白名单）、不碰 H 池
 * （不读 `heldoutSeedsOf` / `finalAnalysisSeedsOf`）、不跑种群（本文件只用单线 `v3-tool`）。
 */

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { assertSeedPoolsV1 } from "../seed-pools.js"
import { BudgetLedger } from "./v3-budget.js"
import { acceptV3PortfolioArtifact, createV3Actors } from "./v3-actors.js"
import type { V3Artifact } from "./v3-cycle.js"
import { createV3GamePorts } from "./v3-games-ports.js"
import { V3_SANDBOX_COR_MAX } from "../cli/v3-sandbox-correction.js"
import {
  buildV3SmokeInputs,
  V3_SMOKE_DEFAULT_MODEL,
  V3_SMOKE_OUR_DECK,
  type V3SmokeInputs,
} from "../../../../scripts/ops/v3-smoke-inputs.js"
import {
  V3_SANDBOX_GAME_VERSION,
  buildSandboxDraft,
  sandboxCommandOf,
  sandboxDeckFacts,
  sandboxLineOf,
  sandboxThoughtSummary,
  startScriptedChatServer,
  type ScriptedChatServer,
} from "./v3-sandbox-cli-fixture.js"

/** 真批规模：3 对手 × 1 raw seed × 2 座 = **6 局**（负责人给的上限） */
const GAMES_PER_OPPONENT = 2
const EXPECTED_MATCHES = 6

const facts = sandboxDeckFacts()
const line = sandboxLineOf(facts)
const servers: ScriptedChatServer[] = []
const envBackup: Record<string, string | undefined> = {}

let root = ""
let inputs: V3SmokeInputs
let authored: V3Artifact | null = null
let trainingDir = ""
let failure: unknown = null

/** 把**上一轮真实回注**映射成下一步的骰闸（因果钩子；刻意 ≠ 草稿原值 3） */
function diceGateFromFeedback(feedback: string): number {
  const okSteps = feedback.split("\n").filter((text) => /->\s*ok\b/.test(text)).length
  return okSteps >= 2 ? 5 : 4
}

/** 一条 V3 条件多轴声明（`route_compare` 必须是子进程首轮） */
function routeCompareV3Payload(): string {
  const opener = facts.openers[0]!
  const own = facts.initiativeSkills[opener]!
  const otherSkills = facts.initiativeSkills[facts.openers[1]!]!
  const axis = (id: string, second: number, keyCard?: number): Record<string, unknown> => ({
    id,
    ...(keyCard !== undefined ? { keyCard } : {}),
    actions: [{ kind: "useSkill", defId: own[0]! }, { kind: "useSkill", defId: second }],
    r1Dice: { start: 8, shared: [], branch: [{ on: "开局战技", dice: 3 }], totalSpent: 3, end: 5 },
    r1EndEnergy: [{ characterDefId: opener, energy: 1 }],
    rationale: `轴 ${id}：先用 ${opener} 的元素技能把附着挂在场上`,
    tradeoff: `轴 ${id} 放弃当回合两点骰，换取下一回合的行动权`,
  })
  return JSON.stringify({
    action: "route_compare",
    sharedPrefix: [],
    mainAxis: axis("main", own[1]!),
    branches: [axis("branch-a", otherSkills[0]!, facts.keyCard)],
  })
}

/**
 * 读子进程的 harness 旁档。
 *
 * 路径由生产侧决定，**不是**我猜的：快环写 `<out>/reflect.harness.json`，
 * 慢环分层写 `<out>/rewrite.v3.<layer>.harness.json`（`general` / `single.train`）。
 */
function harnessOf(path: string): {
  turns: number
  terminatedBy: string
  sandbox?: { corMax: number; callsAccepted: number; callsRejected: number; corGranted: number; records: unknown[] }
} {
  expect(existsSync(path), `${path} 缺失`).toBe(true)
  return JSON.parse(readFileSync(path, "utf-8")) as never
}

/** 单线 Tool 臂清单（覆盖夹具给的默认值：arm + 真批局数 + caps） */
function toolArmConfig(base: V3SmokeInputs["config"]): Record<string, unknown> {
  return {
    ...base,
    arm: "v3-tool",
    rounds: 1,
    crn: { gamesPerOpponentPerRound: GAMES_PER_OPPONENT, seedsFromEvidencePool: true },
    caps: { games: 64, calls: 64, tokens: 8_000_000 },
    notes: "WP4 真批证据夹具（v3-sandbox-cli-evidence-integration.test.ts）",
  }
}

beforeAll(async () => {
  envBackup.OPENAI_BASE_URL = process.env.OPENAI_BASE_URL
  envBackup.OPENAI_API_KEY = process.env.OPENAI_API_KEY
  envBackup.OPENAI_MODEL = process.env.OPENAI_MODEL
  envBackup.GI_V3_BUDGET_DIR = process.env.GI_V3_BUDGET_DIR

  root = mkdtempSync(join(tmpdir(), "wp4-tool-evidence-"))
  inputs = await buildV3SmokeInputs({
    outRoot: root,
    runId: "wp4-tool-evidence",
    rounds: 1,
    gamesPerOpponentPerRound: GAMES_PER_OPPONENT,
    caps: { games: 64, calls: 64, tokens: 8_000_000 },
    deterministicSeed: "wp4-tool-evidence-1",
  })
  const config = toolArmConfig(inputs.config)

  // ── 起草：真子进程（route_compare → draft → final；Single 继承 General 首发）──
  const authorServer = await startScriptedChatServer({
    sessionKeyOf: ({ firstUser }) => (firstUser.includes("# Opponent deck (known,") ? "single" : "general"),
    reply: ({ turnIndex, lastUser, messages }) => {
      const firstUser = messages.find((message) => message.role === "user")?.content ?? ""
      const inheritOpening = firstUser.includes("# Opponent deck (known,")
      if (turnIndex === 0) return routeCompareV3Payload()
      if (turnIndex === 1) {
        return JSON.stringify({ action: "draft", plan: buildSandboxDraft({ facts, diceGate: 3, inheritOpening }) })
      }
      return JSON.stringify({ action: "final", plan: buildSandboxDraft({ facts, diceGate: 3, inheritOpening }) })
    },
  })
  servers.push(authorServer)

  const budgetDir = join(root, "budget")
  await BudgetLedger.init({ dir: budgetDir, maxCalls: 64, maxGames: 64, maxTokens: 8_000_000 })
  const actors = createV3Actors({
    config: config as never,
    workspaceRoot: inputs.dir,
    budgetDir,
    runDir: inputs.dir,
    env: {
      ...process.env,
      GI_TCG_AUTHOR_ASSETS: "repository",
      OPENAI_BASE_URL: authorServer.url,
      OPENAI_API_KEY: "offline-test-placeholder-key",
      OPENAI_MODEL: V3_SMOKE_DEFAULT_MODEL,
      GI_V3_BUDGET_DIR: budgetDir,
    },
    timeouts: { authorMs: 300_000, rewriteMs: 300_000, reflectMs: 300_000 },
  })

  try {
    authored = await actors.author()

    // ── 真批证据：E1 上 3 对手 × 1 seed × 2 座 = 6 局（真引擎） ──
    const pools = assertSeedPoolsV1(JSON.parse(readFileSync(inputs.seedPoolsPath, "utf-8")))
    const e1 = pools.pools.find((pool) => pool.id === "E1")
    if (e1 === undefined) throw new Error("种子池缺 E1（夹具契约变化）")
    const ports = createV3GamePorts({
      config: config as never,
      workspaceRoot: inputs.dir,
      seedPools: pools,
      reserve: async () => {},
    })
    const batch = await ports.evidence(authored, e1, join(inputs.dir, "evidence-r1"))
    if (batch.matches !== EXPECTED_MATCHES) {
      throw new Error(`真批局数 ${batch.matches} ≠ ${EXPECTED_MATCHES}（夹具契约变化）`)
    }
    const dir = batch.runsByOpponent["train"]
    if (dir === undefined) throw new Error("真批缺演化对手的 run 目录")
    trainingDir = dir
  } catch (error) {
    failure = error
  }
  // 起草（2 个子进程 × 3 轮）+ 真批 6 局都在这里跑：默认 10s 的 hook 超时不够
}, 900_000)

afterAll(async () => {
  for (const server of servers.splice(0)) await server.close()
  for (const [key, value] of Object.entries(envBackup)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  if (root !== "" && process.env.KEEP_WP4_EVIDENCE !== "1") rmSync(root, { recursive: true, force: true })
  else if (root !== "") process.stdout.write(`\n[wp4-evidence] artifacts kept at ${root}\n`)
})

/** 建成一次的 Tool 臂 actors（真子进程 + 真账本） */
async function actorsFor(server: ScriptedChatServer): Promise<ReturnType<typeof createV3Actors>> {
  const budgetDir = join(root, "budget")
  await BudgetLedger.init({ dir: budgetDir, maxCalls: 64, maxGames: 64, maxTokens: 8_000_000 })
  return createV3Actors({
    config: toolArmConfig(inputs.config) as never,
    workspaceRoot: inputs.dir,
    budgetDir,
    runDir: inputs.dir,
    env: {
      ...process.env,
      GI_TCG_AUTHOR_ASSETS: "repository",
      OPENAI_BASE_URL: server.url,
      OPENAI_API_KEY: "offline-test-placeholder-key",
      OPENAI_MODEL: V3_SMOKE_DEFAULT_MODEL,
      GI_V3_BUDGET_DIR: budgetDir,
    },
    timeouts: { authorMs: 300_000, rewriteMs: 300_000, reflectMs: 300_000 },
  })
}

// ── ① 真批证据前置（≤6 局，合格 E1） ─────────────────────────────────────────

describe("① 真批证据（≤6 局）", () => {
  it("起草与真批都跑通（真子进程 + 真引擎 6 局）", () => {
    if (failure !== null) console.log("FIRST FAILURE: " + (failure instanceof Error ? failure.stack ?? failure.message : String(failure)))
    expect(failure === null ? "ok" : "跑挂").toBe("ok")
    expect(authored).not.toBeNull()
    expect(trainingDir).not.toBe("")
  })

  it("证据目录带逐局 trace + 边界快照（reflect/rewrite 的观测面要求两侧都在）", () => {
    expect(existsSync(trainingDir)).toBe(true)
    const games = readdirSync(trainingDir).filter((name) => name.startsWith("game-"))
    // 每对手 = 1 raw seed × 两座 = 2 局；三对手共 6 局（本文件的上限）
    expect(games).toHaveLength(2)
    for (const game of games) {
      expect(existsSync(join(trainingDir, game, "plan_trace.json"))).toBe(true)
      expect(existsSync(join(trainingDir, game, "plan_boundary_snapshots.json"))).toBe(true)
    }
    // 版本钉扎：summary 的 gameVersion 必须等于配置值（否则 reflect/rewrite 的版本闸必拒）
    const summary = JSON.parse(readFileSync(join(trainingDir, "summary.json"), "utf-8")) as { gameVersion?: string }
    expect(summary.gameVersion).toBe(V3_SANDBOX_GAME_VERSION)
  })
})

// ── ② 快环 reflect --patch：真沙盒 → 真修正 ──────────────────────────────────

describe("② plan:reflect --patch --v3-sandbox（真子进程 + 真沙盒）", () => {
  it("patch 之后的沙盒命令被受理（COR=1），final 被装载且行为变了", async () => {
    if (authored === null) throw new Error("起草阶段未产出 artifact")

    const command = sandboxCommandOf({ facts, steps: line.slice(0, 2) })
    const patchOf = (dice: number): string => JSON.stringify({
      action: "patch",
      predictionPostmortem: "R1 里该规则从未命中：骰闸过紧，放宽一档应能吃到行动权。",
      ops: [{
        op: "revise",
        ruleRef: "general:global:10",
        when: [{ field: "dice.total", op: ">=", value: dice }],
        reason: `perRuleHits=0 且 thenMiss>0：把骰闸放宽到 dice.total>=${dice}`,
      }],
    })
    const finalOf = (gate: number): string => JSON.stringify({
      action: "final",
      result: {
        predictionPostmortem: "放宽骰闸后首回合行动权兑现；沙盒读数确认了这条线的可支付性。",
        ruleVerdicts: [
          { ruleRef: "general:global:10", verdict: "revise", justification: `骰闸按沙盒读数重钉为 ${gate}` },
          { ruleRef: "general:global:90", verdict: "keep", justification: "无条件收尾兜底，不改" },
          { ruleRef: "general:opening:0", verdict: "keep", justification: "首发与对照声明一致" },
          { ruleRef: "general:intent:setup:global:10", verdict: "keep", justification: "意图层抢占规则不变" },
          { ruleRef: "general:intent:pivot:global:10", verdict: "keep", justification: "意图层消耗规则不变" },
          { ruleRef: "single:train:global:10", verdict: "keep", justification: "Single 层不动" },
          { ruleRef: "single:train:global:90", verdict: "keep", justification: "Single 收尾不动" },
          // Single 的**意图层**规则也在 in-scope 集合里：漏这两条会让 final 被
          // "scoped ruleVerdicts coverage is missing 2 required ruleRef(s)" 弹回，
          // 轮次耗尽后退化成 turn_cap_draft（只写 plans/，不写 portfolio.r<N>.json）。
          { ruleRef: "single:train:intent:setup:global:10", verdict: "keep", justification: "Single 意图层抢占规则不动" },
          { ruleRef: "single:train:intent:pivot:global:10", verdict: "keep", justification: "Single 意图层消耗规则不动" },
        ],
      },
    })

    // 轮次剧本：patch → sandbox → patch（按读数改闸）→ final
    const server = await startScriptedChatServer({
      sessionKeyOf: () => "reflect",
      reply: ({ turnIndex, lastUser }) => {
        if (turnIndex === 0) return patchOf(5)
        if (turnIndex === 1) return JSON.stringify(command)
        if (turnIndex === 2) return patchOf(diceGateFromFeedback(lastUser))
        return finalOf(diceGateFromFeedback(lastUser))
      },
    })
    servers.push(server)

    const actors = await actorsFor(server)
    const outDir = join(inputs.dir, "r1", "reflect")
    const child = await actors.revise({ parent: authored, path: "fast", round: 1, trainingDirs: [trainingDir], outDir })

    // ① 沙盒真的被受理（不是"CLI 认旗标"）
    const harness = harnessOf(join(outDir, "reflect.harness.json"))
    expect(harness.terminatedBy).toBe("final")
    expect(harness.sandbox, "Tool 臂 reflect 的 harness 必须有 sandbox 段").toBeDefined()
    expect(harness.sandbox!.callsAccepted).toBe(1)
    expect(harness.sandbox!.corGranted).toBe(1)
    expect(harness.sandbox!.corMax).toBe(V3_SANDBOX_COR_MAX)
    expect(harness.sandbox!.callsRejected).toBe(0)
    expect(harness.sandbox!.records).toHaveLength(1)
    // 修复真正发生：工具占用既有轮次（4 轮 = 3 生产轮 + 1 追加）
    expect(harness.turns).toBe(4)

    // ② 模型确实看到了真实回注（引擎读数进了后续轮）
    const seen = server.requests.filter((request) => request.messages.some((message) => message.content.includes("Sandbox dry_run_opening")))
    expect(seen.length).toBeGreaterThan(0)

    // ③ 产物被生产装载器接受，且行为与父代不同（patch 真的改了东西）
    expect(existsSync(join(outDir, "portfolio.r1.json"))).toBe(true)
    const accepted = await acceptV3PortfolioArtifact({
      manifestPath: join(outDir, "portfolio.r1.json"),
      expectedGameVersion: V3_SANDBOX_GAME_VERSION,
    })
    expect(accepted.artifact.behaviorId).toBe(child.behaviorId)
    expect(child.behaviorId).not.toBe(authored.behaviorId)

    process.stdout.write(`\n[wp4-reflect] turns=${harness.turns} sandbox=${JSON.stringify({ accepted: harness.sandbox!.callsAccepted, granted: harness.sandbox!.corGranted })} modelCalls=${server.requests.length}\n`)
  }, 900_000)
})

// ── ③ 慢环 rewrite：真沙盒 → 真修正 ─────────────────────────────────────────

describe("③ plan:rewrite --v3-sandbox（真子进程 + 真沙盒）", () => {
  it("General 层沙盒受理后 final 被装载（分层重写仍过跨层判据）", async () => {
    if (authored === null) throw new Error("起草阶段未产出 artifact")

    const command = sandboxCommandOf({ facts, steps: line.slice(0, 2) })
    /** 一层 rewrite 的最终载荷（硬口径照 WP2 已验形状：≥2 条反事实 + 非空意图） */
    const finalOf = (targetLayer: string, gate: number): string => {
      const isGeneral = targetLayer === "general"
      return JSON.stringify({
        action: "final",
        result: {
          version: "RewritePlanResultV1",
          targetLayer,
          architectureSummary: "把开局改为首发角色先铺元素，并把收尾条件从无条件结束改成达标后早结束。",
          counterfactualDiagnosis: [
            {
              evidenceRef: "game-0001 R1",
              observedAction: "首回合把骰子花在无关卡牌上",
              counterfactualAction: "首回合直接开元素战技",
              expectedMechanismShift: "元素附着提前一回合，爆发提前",
              structuralChange: "替换 opening.chooseActive 与首条规则",
              ...(isGeneral ? { axisKind: "opening", candidateOpenerDefIds: [facts.openers[0]!], expectedOpeningLedger: "R1 8 骰 → 战技 3 骰 → 余 5 骰" } : {}),
            },
            {
              evidenceRef: "game-0002 R2",
              observedAction: "收尾规则在达标后仍继续行动",
              counterfactualAction: "达成目标后立即 declareEnd 保留骰",
              expectedMechanismShift: "少浪费一回合的行动权",
              structuralChange: "收尾规则改为条件化",
              ...(isGeneral ? { axisKind: "opening", candidateOpenerDefIds: [facts.openers[0]!], expectedOpeningLedger: "R2 起保有 2 骰余量" } : {}),
            },
          ],
          revisedPlan: buildSandboxDraft({ facts, diceGate: gate, inheritOpening: !isGeneral, author: `wp4-rewrite-${targetLayer}` }),
        },
      })
    }

    const server = await startScriptedChatServer({
      // rewrite 的两层用 `# Target layer: …` 区分（author 的对手段在这里不出现）
      sessionKeyOf: ({ firstUser }) => (firstUser.includes("# Target layer: single:") ? "single" : "general"),
      reply: ({ turnIndex, lastUser, messages }) => {
        const firstUser = messages.find((message) => message.role === "user")?.content ?? ""
        const targetLayer = firstUser.includes("# Target layer: single:") ? "single:train" : "general"
        // General 层：先要一次沙盒读数，再按读数定稿；Single 层直接定稿（同一次 run 内省下预算）
        if (targetLayer === "general" && turnIndex === 0) return JSON.stringify(command)
        return finalOf(targetLayer, diceGateFromFeedback(lastUser))
      },
    })
    servers.push(server)

    const actors = await actorsFor(server)
    const outDir = join(inputs.dir, "r1", "rewrite")
    const child = await actors.revise({ parent: authored, path: "slow", round: 1, trainingDirs: [trainingDir], outDir })

    // ① General 层沙盒受理（rewrite 的修错回合同样有 COR 窗口）
    const harness = harnessOf(join(outDir, "rewrite.v3.general.harness.json"))
    expect(harness.terminatedBy).toBe("final")
    expect(harness.sandbox, "Tool 臂 rewrite 的 harness 必须有 sandbox 段").toBeDefined()
    expect(harness.sandbox!.callsAccepted).toBe(1)
    expect(harness.sandbox!.corGranted).toBe(1)
    expect(harness.sandbox!.records).toHaveLength(1)

    // ② 回注真的进了模型上下文
    const seen = server.requests.filter((request) => request.messages.some((message) => message.content.includes("Sandbox dry_run_opening")))
    expect(seen.length).toBeGreaterThan(0)

    // ③ 分层产物齐备且被装载器接受
    expect(existsSync(join(outDir, "portfolio.r1.json"))).toBe(true)
    expect(existsSync(join(outDir, "plans", "general.r1.json"))).toBe(true)
    const accepted = await acceptV3PortfolioArtifact({
      manifestPath: join(outDir, "portfolio.r1.json"),
      expectedGameVersion: V3_SANDBOX_GAME_VERSION,
    })
    expect(accepted.artifact.behaviorId).toBe(child.behaviorId)

    process.stdout.write(`\n[wp4-rewrite] turns=${harness.turns} sandbox=${JSON.stringify({ accepted: harness.sandbox!.callsAccepted, granted: harness.sandbox!.corGranted })} modelCalls=${server.requests.length}\n`)
  }, 900_000)
})
