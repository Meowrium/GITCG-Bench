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
 * model-tournament 的 r0 十会话编排窄测试（零 LLM、零引擎）：
 * General 先行 → 8 个 Single 读取已合格 General 并行生成 → 1 次 portfolio compose
 * → 结构/初始行为/质量准入 → 冻结 portfolio.r0.json + portfolio.json。
 *
 * 注入点是 authorProducer 的 runLlm（真实实现 = pnpm 子进程）；测试用假实现写出
 * 合法产物并调用真实产物准入（assertAuthorArtifact / assertComposeArtifact，经
 * validateArtifact 回调），compose 步骤直接跑真实 runPortfolioCompose + mock responder。
 */

import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import type { Version } from "@gi-tcg/core"
import type { GamePlanV1 } from "../../src/runtime/plan-oneshot/game-plan-v1.js"
import { computePlanId } from "../../src/runtime/plan-oneshot/validate.js"
import { runPortfolioCompose } from "../../src/runtime/plan-oneshot/cli/portfolio-compose/compose.js"
import { resolveTournamentConfig } from "./tournament-config.js"
import { authorCandidateCountOf, authorProducer, battleConcurrencyOf, candidateReviewIssues, harnessTurnsArgsOf, parseReflectTurnsRecovery, reflectRecoveryTurnsOf, reconcileGenerationFailures, resolvedSnapshotOf, type AuthorContext, type AuthorRunLlm } from "./model-tournament.js"
import { candidateMechanismDiffOf } from "../../src/runtime/plan-oneshot/plan-diff.js"
import { loadState, markDone, recordFailure, saveState } from "./tournament-state.js"
import type { ResolvedTournament, TournamentConfig, TournamentModel } from "./tournament-config.js"

const PKG_ROOT = resolve(fileURLToPath(new URL("../../", import.meta.url)))
const ENV_LABEL = "v6.3"
const MODEL: TournamentModel = {
  name: "fake-model",
  baseUrl: "http://127.0.0.1:9/v1",
  model: "fake-model",
  apiKeyEnv: "TOURNAMENT_ORCH_TEST_KEY",
}

interface Call {
  script: string
  key: string
  args: string[]
}

function keyOf(kind: string, ids: string): string {
  return ["author", MODEL.name, ENV_LABEL, kind, ids].join("|")
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify(value, null, 2) + "\n", "utf-8")
}

function flag(args: string[], name: string): string {
  const i = args.indexOf("--" + name)
  const value = i >= 0 ? args[i + 1] : undefined
  if (value === undefined) throw new Error("missing --" + name + " in " + args.join(" "))
  return value
}

async function loadExamplePlan(): Promise<GamePlanV1> {
  return JSON.parse(await readFile(join(PKG_ROOT, "examples/plans/example-plan.json"), "utf-8")) as GamePlanV1
}

async function makeCtx(root: string, deckCount: number): Promise<AuthorContext> {
  const example = await loadExamplePlan()
  const deck = example.context.deckCode
  const decks = Array.from({ length: deckCount }, () => deck)
  const config: TournamentConfig = {
    models: [MODEL],
    environments: [{ label: ENV_LABEL, gameVersion: "v6.3.0", decks }],
    gamesPerCell: 1,
    rounds: 1,
    evidenceScope: "own-generations",
    seedBase: 7,
    outRoot: root,
    gameArchive: { stateLogSample: 0 },
    llmConcurrency: 2,
    // 这些用例验的是编排（General→Single→compose）与 legacy 产物闸，产物不带候选旁档 ⇒
    // 显式声明 legacy 单稿（缺省现在是正式双候选，见 B1 收尾 t31）；多候选用例自行覆盖该字段
    authorCandidates: 1,
  }
  const resolved: ResolvedTournament = {
    config,
    envs: [{ label: ENV_LABEL, gameVersion: "v6.3.0" as Version, decks, deckSummaries: [] }],
  }
  const statePath = join(root, "state.json")
  return {
    config,
    resolved,
    outRoot: root,
    statePath,
    state: await loadState(statePath, "test-config"),
    giRoot: PKG_ROOT,
    benchmarkRoot: resolve(PKG_ROOT, "../benchmark"),
    treeBenchRoot: resolve(PKG_ROOT, "../benchmark/tree-bench"),
    roundFilter: undefined,
    denseSubset: undefined,
  }
}

function makePlan(example: GamePlanV1, kind: "general" | "single", ownDeck: string, oppDeck: string): GamePlanV1 {
  const plan = structuredClone(example)
  plan.context = {
    ...plan.context,
    deckCode: ownDeck,
    opponent: kind === "general" ? { kind: "unknown_deck" } : { kind: "known_deck", deckCode: oppDeck },
  }
  plan.planId = computePlanId(plan)
  return plan
}

/** 真实 runLlmSubprocess 的语义镜像：写产物 → 产物准入 → markDone + 落盘；失败记 failure。 */
function makeRunLlm(input: {
  calls: Call[]
  example: GamePlanV1
  composeMode: "ok" | "turn-cap"
  failSingleKey?: string
}): AuthorRunLlm {
  const { calls, example, composeMode, failSingleKey } = input
  return async (ctx, _model, _envInjection, key, script, args, _attempts, validateArtifact) => {
    calls.push({ script, key, args })
    try {
      if (script === "plan:author") {
        const out = flag(args, "out")
        const parts = key.split("|")
        const kind = parts[3]
        const ids = parts[4] ?? ""
        if (kind === "general") {
          await writeJson(out, makePlan(example, "general", flag(args, "deck"), ""))
        } else {
          // Single 必须读取已合格的 General（文件存在 + 全部内容可解析 + unknown_deck）
          const generalPath = flag(args, "general-plan")
          const general = JSON.parse(await readFile(generalPath, "utf-8")) as GamePlanV1
          if (general.context.opponent.kind !== "unknown_deck") {
            throw new Error("single 读到的 General 不是 unknown_deck：" + generalPath)
          }
          await writeJson(out, makePlan(example, "single", flag(args, "deck"), flag(args, "opponent-deck")))
        }
        const harness = key === failSingleKey
          ? { terminatedBy: "turn_cap_draft", planWritten: false, salvage: false }
          : { terminatedBy: "final", planWritten: true, salvage: false }
        await writeJson(out + ".harness.json", harness)
        void ids
      } else {
        const portfolioPath = flag(args, "portfolio")
        const outDir = flag(args, "out")
        const turns = Number(flag(args, "turns"))
        // draft manifest 必须已由 General + 全部 Single 组装完成
        JSON.parse(await readFile(portfolioPath, "utf-8"))
        let turn = 0
        const responder = async () => {
          turn++
          const content = composeMode === "turn-cap" && turn === 1
            ? { action: "draft" }
            : turn === 1
              ? { action: "patch", ops: [{ op: "set_fallback", layer: "general", policy: "conservative", reason: "orchestration test patch" }] }
              : composeMode === "turn-cap"
                ? { action: "patch", ops: [{ op: "set_fallback", layer: "general", policy: "conservative", reason: "turn cap patch" }] }
                : { action: "final" }
          return { content: JSON.stringify(content), finishReason: "stop" }
        }
        const result = await runPortfolioCompose({
          portfolioPath,
          outDir,
          turns,
          moduleBudget: 4,
          perTurnModules: 2,
          maxPatchOps: 8,
          maxTokens: 4096,
          maxTokensSource: "cli",
          temperature: 0.2,
          seed: 1,
          thinking: false,
          stream: false,
        }, "test compose protocol", responder)
        if (!result.landing.planWritten) throw new Error("compose 未获正式产物：" + result.outcome.stats.terminatedBy)
      }
      await validateArtifact?.()
      markDone(ctx.state, key)
      await saveState(ctx.statePath, ctx.state)
      return true
    } catch (e) {
      recordFailure(ctx.state, key, "author", e instanceof Error ? e.message : String(e))
      await saveState(ctx.statePath, ctx.state)
      return false
    }
  }
}

function indexOfCall(calls: Call[], key: string): number {
  return calls.findIndex((c) => c.key === key)
}

describe("model-tournament r0 十会话编排", () => {
  it("General 先行 → 8 个 Single 读取 General → 1 次 compose 冻结 r0", async () => {
    const root = await mkdtemp(join(tmpdir(), "tournament-orchestration-"))
    process.env[MODEL.apiKeyEnv] = "test-only-key"
    try {
      const example = await loadExamplePlan()
      const ctx = await makeCtx(root, 8)
      const calls: Call[] = []
      await authorProducer(ctx, { runLlm: makeRunLlm({ calls, example, composeMode: "ok" }), retryDelayMs: 0 })

      const plansDir = join(root, "plans", MODEL.name, ENV_LABEL)
      const generalCalls = calls.filter((c) => c.key.split("|")[3] === "general")
      const singleCalls = calls.filter((c) => c.key.split("|")[3] === "single")
      const composeCalls = calls.filter((c) => c.script === "plan:compose")
      expect(generalCalls).toHaveLength(8)
      expect(singleCalls).toHaveLength(64)
      expect(composeCalls).toHaveLength(8)
      expect(calls).toHaveLength(80)

      for (let di = 0; di < 8; di++) {
        const generalKey = keyOf("general", String(di))
        const composeKey = keyOf("compose", String(di))
        const generalIndex = indexOfCall(calls, generalKey)
        const composeIndex = indexOfCall(calls, composeKey)
        expect(generalIndex).toBeGreaterThanOrEqual(0)
        expect(composeIndex).toBeGreaterThan(generalIndex)
        for (let dj = 0; dj < 8; dj++) {
          const singleKey = keyOf("single", di + "-vs-" + dj)
          const singleIndex = indexOfCall(calls, singleKey)
          expect(singleIndex).toBeGreaterThan(generalIndex)
          expect(composeIndex).toBeGreaterThan(singleIndex)
          const singleCall = calls[singleIndex]!
          expect(flag(singleCall.args, "general-plan")).toBe(join(plansDir, "general." + di + ".r0.json"))
        }
        // 十会话全部置 done，且没有失败记录
        expect(ctx.state.done[generalKey]).toBe(true)
        expect(ctx.state.done[composeKey]).toBe(true)
        expect(ctx.state.done[keyOf("manifest", String(di))]).toBe(true)

        const pDir = join(root, "portfolios", MODEL.name, ENV_LABEL, String(di))
        const versioned = JSON.parse(await readFile(join(pDir, "portfolio.r0.json"), "utf-8")) as {
          version: string
          generalPlan: string
          singles: Array<{ label: string; opponentDeckCode: string; planRef: string }>
        }
        const current = JSON.parse(await readFile(join(pDir, "portfolio.json"), "utf-8")) as unknown
        expect(current).toEqual(versioned)
        expect(versioned.version).toBe("PlanPortfolioV1")
        expect(versioned.generalPlan).toBe("plans/general.r0.json")
        expect(versioned.singles).toHaveLength(8)
        const assessment = JSON.parse(await readFile(join(pDir, "compose.assessment.json"), "utf-8")) as { admissible?: boolean }
        expect(assessment.admissible).toBe(true)
      }
      expect(ctx.state.failures).toEqual([])
    } finally {
      delete process.env[MODEL.apiKeyEnv]
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)

  it("某个 Single 未过准入 → 该 portfolio 不组合、不冻结 r0；整代留失败记录", async () => {
    const root = await mkdtemp(join(tmpdir(), "tournament-orchestration-incomplete-"))
    process.env[MODEL.apiKeyEnv] = "test-only-key"
    try {
      const example = await loadExamplePlan()
      const ctx = await makeCtx(root, 2)
      const calls: Call[] = []
      const failSingleKey = keyOf("single", "0-vs-1")
      await authorProducer(ctx, {
        runLlm: makeRunLlm({ calls, example, composeMode: "ok", failSingleKey }),
        retryDelayMs: 0,
      })

      // di=0 缺一个 Single ⇒ 第 10 个会话不启动；di=1 不受影响
      const composeKeys = calls.filter((c) => c.script === "plan:compose").map((c) => c.key)
      expect(composeKeys).toEqual([keyOf("compose", "1")])
      const pDir0 = join(root, "portfolios", MODEL.name, ENV_LABEL, "0")
      await expect(readFile(join(pDir0, "portfolio.r0.json"), "utf-8")).rejects.toThrow()
      await expect(readFile(join(pDir0, "portfolio.json"), "utf-8")).rejects.toThrow()
      const pDir1 = join(root, "portfolios", MODEL.name, ENV_LABEL, "1")
      await expect(readFile(join(pDir1, "portfolio.r0.json"), "utf-8")).resolves.toBeTruthy()

      const failureKeys = ctx.state.failures.map((f) => f.key)
      expect(failureKeys).toContain(failSingleKey)
      expect(failureKeys).toContain(keyOf("manifest", "0"))
      expect(failureKeys).not.toContain(keyOf("manifest", "1"))
    } finally {
      delete process.env[MODEL.apiKeyEnv]
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)

  it("compose turn-cap 只留诊断，不冻结 r0（不晋级）", async () => {
    const root = await mkdtemp(join(tmpdir(), "tournament-orchestration-turncap-"))
    process.env[MODEL.apiKeyEnv] = "test-only-key"
    try {
      const example = await loadExamplePlan()
      const ctx = await makeCtx(root, 1)
      const calls: Call[] = []
      await authorProducer(ctx, { runLlm: makeRunLlm({ calls, example, composeMode: "turn-cap" }), retryDelayMs: 0 })

      expect(calls.filter((c) => c.script === "plan:compose")).toHaveLength(1)
      const pDir = join(root, "portfolios", MODEL.name, ENV_LABEL, "0")
      await expect(readFile(join(pDir, "portfolio.r0.json"), "utf-8")).rejects.toThrow()
      await expect(readFile(join(pDir, "portfolio.json"), "utf-8")).rejects.toThrow()
      const harness = JSON.parse(await readFile(join(pDir, "compose.harness.json"), "utf-8")) as {
        terminatedBy?: string
        planWritten?: boolean
      }
      expect(harness.terminatedBy).toBe("failed")
      expect(harness.planWritten).toBe(false)
      expect(ctx.state.failures.some((f) => f.key === keyOf("manifest", "0"))).toBe(true)
    } finally {
      delete process.env[MODEL.apiKeyEnv]
      await rm(root, { recursive: true, force: true })
    }
  })

  it("P3：composeTurns 实际传入 plan:compose 的 --turns（缺省仍为 4）", async () => {
    const root = await mkdtemp(join(tmpdir(), "tournament-orchestration-compose-turns-"))
    process.env[MODEL.apiKeyEnv] = "test-only-key"
    try {
      const example = await loadExamplePlan()
      const ctx = await makeCtx(root, 1)
      ctx.config.composeTurns = 6
      ctx.config.singleTurns = 6
      const calls: Call[] = []
      await authorProducer(ctx, { runLlm: makeRunLlm({ calls, example, composeMode: "ok" }), retryDelayMs: 0 })
      const composeCall = calls.find((c) => c.script === "plan:compose")!
      expect(flag(composeCall.args, "turns")).toBe("6")
      const singleCall = calls.find((c) => c.script === "plan:author" && c.key.includes("|single|"))!
      expect(flag(singleCall.args, "turns")).toBe("6")

      // legacy 缺省：不配置 composeTurns 时仍是 4
      const rootDefault = await mkdtemp(join(tmpdir(), "tournament-orchestration-compose-default-"))
      try {
        const ctxDefault = await makeCtx(rootDefault, 1)
        const defaultCalls: Call[] = []
        await authorProducer(ctxDefault, { runLlm: makeRunLlm({ calls: defaultCalls, example, composeMode: "ok" }), retryDelayMs: 0 })
        expect(flag(defaultCalls.find((c) => c.script === "plan:compose")!.args, "turns")).toBe("4")
        expect(flag(defaultCalls.find((c) => c.script === "plan:author" && c.key.includes("|single|"))!.args, "turns")).toBe("4")
      } finally {
        await rm(rootDefault, { recursive: true, force: true })
      }
    } finally {
      delete process.env[MODEL.apiKeyEnv]
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe("P2/P5 纯函数", () => {
  it("harnessTurnsArgsOf：compose/reflect 各自读取配置，缺省 legacy=4", () => {
    const base = { composeTurns: undefined, reflectTurns: undefined } as unknown as TournamentConfig
    expect(harnessTurnsArgsOf(base, "single")).toEqual(["--turns", "4"])
    expect(harnessTurnsArgsOf(base, "compose")).toEqual(["--turns", "4"])
    expect(harnessTurnsArgsOf(base, "reflect")).toEqual(["--turns", "4"])
    const configured = { singleTurns: 6, composeTurns: 8, reflectTurns: 10 } as unknown as TournamentConfig
    expect(harnessTurnsArgsOf(configured, "single")).toEqual(["--turns", "6"])
    expect(harnessTurnsArgsOf(configured, "compose")).toEqual(["--turns", "8"])
    expect(harnessTurnsArgsOf(configured, "reflect")).toEqual(["--turns", "10"])
  })

  it("parseReflectTurnsRecovery：显式 rounds（1..4）missing-only + 配置 sha 校验", () => {
    const config = { rounds: 4, reflectTurns: 10 } as unknown as TournamentConfig
    const sha = "a".repeat(64)
    const base = {
      schema: "recovery-reflect-turns/1",
      approvedAt: "2026-11-07T09:40:00+08:00",
      approvedBy: "user",
      rounds: [1, 2, 3, 4],
      turns: 12,
      scope: "missing-only",
      configSha256Before: sha,
      note: "r1–r4 缺失单元 12 轮 + gate + nudge；已通过单元不重跑；硬门不变",
    }
    const ok = parseReflectTurnsRecovery(base, sha, config)
    expect(ok.errors).toEqual([])
    expect(ok.recovery).toMatchObject({ rounds: [1, 2, 3, 4], turns: 12, scope: "missing-only" })
    // 乱序输入 → 归一化为升序
    const normalized = parseReflectTurnsRecovery({ ...base, rounds: [3, 1, 2] }, sha, config)
    expect(normalized.errors).toEqual([])
    expect(normalized.recovery?.rounds).toEqual([1, 2, 3])
    // 兼容旧单值 round（仍是 1..rounds 内）
    const legacy = parseReflectTurnsRecovery({ ...base, rounds: undefined, round: 1 }, sha, config)
    expect(legacy.errors).toEqual([])
    expect(legacy.recovery?.rounds).toEqual([1])

    expect(parseReflectTurnsRecovery({ ...base, configSha256Before: "b".repeat(64) }, sha, config).errors.join(";")).toContain("sha256 不一致")
    expect(parseReflectTurnsRecovery({ ...base, rounds: [0] }, sha, config).errors.join(";")).toContain("rounds 含非法代际")
    expect(parseReflectTurnsRecovery({ ...base, rounds: [5] }, sha, config).errors.join(";")).toContain("rounds 含非法代际")
    expect(parseReflectTurnsRecovery({ ...base, rounds: [] }, sha, config).errors.join(";")).toContain("rounds 不得为空")
    expect(parseReflectTurnsRecovery({ ...base, rounds: [1, 1] }, sha, config).errors.join(";")).toContain("rounds 不得重复")
    expect(parseReflectTurnsRecovery({ ...base, turns: 0 }, sha, config).errors.join(";")).toContain("turns 必须是")
    expect(parseReflectTurnsRecovery({ ...base, turns: 12.5 }, sha, config).errors.join(";")).toContain("turns 必须是")
    expect(parseReflectTurnsRecovery({ ...base, scope: "all" }, sha, config).errors.join(";")).toContain("missing-only")
    expect(parseReflectTurnsRecovery({ ...base, schema: "recovery/2" }, sha, config).errors.join(";")).toContain("schema")
    expect(parseReflectTurnsRecovery(null, sha, config).errors.length).toBeGreaterThan(0)
  })

  it("reflectRecoveryTurnsOf：只对显式 rounds 生效；未启用/其它代际返回 undefined（legacy 10 轮）", () => {
    const recovery = { rounds: [1, 2], turns: 12 } as unknown as Parameters<typeof reflectRecoveryTurnsOf>[0]
    expect(reflectRecoveryTurnsOf(recovery, 1)).toBe(12)
    expect(reflectRecoveryTurnsOf(recovery, 2)).toBe(12)
    expect(reflectRecoveryTurnsOf(recovery, 3)).toBeUndefined()
    expect(reflectRecoveryTurnsOf(undefined, 1)).toBeUndefined()
  })

  it("reconcileGenerationFailures：只清除已完整代的 generation|r，保留未完成代", () => {
    const state = {
      version: 1 as const,
      configPath: "cfg",
      done: { "evolve|A|v4.0|0|r1": true as const },
      failures: [
        { key: "generation|r1", subcommand: "evolve", error: "incomplete", at: "2026-01-01T00:00:00.000Z" },
        { key: "generation|r2", subcommand: "evolve", error: "incomplete", at: "2026-01-01T00:00:00.000Z" },
      ],
    }
    const cleared = reconcileGenerationFailures(state, 4, (r) => r === 1)
    expect(cleared).toEqual(["generation|r1"])
    expect(state.failures.map((failure) => failure.key)).toEqual(["generation|r2"])
  })
})

describe("resolvedSnapshotOf（H 首 seed 透传回归）", () => {
  const snapshotOf = (measureFirstSeed?: number) =>
    resolvedSnapshotOf(
      {
        config: {
          models: [],
          environments: [],
          gamesPerCell: 1,
          rounds: 4,
          evidenceScope: "own-generations",
          seedBase: 7,
          outRoot: "output/x",
          gameArchive: { stateLogSample: 0 },
          ...(measureFirstSeed !== undefined ? { measureFirstSeed } : {}),
        },
        envs: [],
      },
      "output/x/tournament.json",
      "2026-11-08T00:00:00.000Z",
    )

  it("把 config.measureFirstSeed 写进 tournament.resolved.json 快照（缺失会让 measure CLI 回退 91_000_000）", () => {
    expect(snapshotOf(169_000_000).measureFirstSeed).toBe(169_000_000)
    expect(snapshotOf()).not.toHaveProperty("measureFirstSeed")
    expect(snapshotOf(169_000_000).resolvedAt).toBe("2026-11-08T00:00:00.000Z")
  })
})

// ── B1（P1-5 多候选强制，2026-11-09）────────────────────────────────────────
// 口径：authorCandidates ≥2 时每个 author 单元必须产出 N 个**机制上有差异**的候选包
// （plan:author 的 --candidates/--candidate-differentiation 路径），产物准入按
// candidate-review 旁档 + alternates 里的整份计划**重算**判决；单稿即不合格。

describe("B1 多候选强制（authorCandidates）", () => {
  /** index 0 = 基准；index ≥1 = 在 opening 与 rules 上各改一条实质叶子（判据要求）。 */
  function candidatePlan(
    example: GamePlanV1,
    kind: "general" | "single",
    ownDeck: string,
    oppDeck: string,
    index: number,
    substantive: boolean,
  ): GamePlanV1 {
    const plan = makePlan(example, kind, ownDeck, oppDeck)
    if (index === 0) return plan
    const mutated = structuredClone(plan)
    if (!substantive) {
      // 「只换说法」形态：author 与 reason 改掉（planId 因此变化），实质叶零差异 ——
      // 判据必须把它读成同一候选（reason/author 属 plan-diff 的非实质叶）。
      mutated.author = "alt-route-" + String(index)
      mutated.opening.chooseActive = [{ ...mutated.opening.chooseActive[0]!, reason: "换一种说法的同一路线" }]
    } else {
      mutated.opening.chooseActive = [{ characterDefId: 1404 + index, reason: "另一条首发路线" }]
      mutated.rules[0] = {
        ...mutated.rules[0]!,
        when: [{ field: "round", op: ">=", value: 2 + index }],
      }
    }
    mutated.planId = computePlanId(mutated)
    return mutated
  }

  type CandidateMode = "distinct" | "identical" | "no-sidecar"

  /** plan:author 侧写 plan + harness + candidate-review + alternates；compose 交给真实现镜像。 */
  function makeCandidateRunLlm(input: {
    calls: Call[]
    example: GamePlanV1
    compose: AuthorRunLlm
    mode: CandidateMode
    count: number
  }): AuthorRunLlm {
    const { calls, example, compose, mode, count } = input
    return async (ctx, model, envInjection, key, script, args, attempts, validateArtifact) => {
      if (script !== "plan:author") return compose(ctx, model, envInjection, key, script, args, attempts, validateArtifact)
      calls.push({ script, key, args })
      try {
        const out = flag(args, "out")
        const parts = key.split("|")
        const kind = parts[3] === "single" ? "single" : "general"
        if (kind === "single") {
          const general = JSON.parse(await readFile(flag(args, "general-plan"), "utf-8")) as GamePlanV1
          if (general.context.opponent.kind !== "unknown_deck") throw new Error("single 读到的 General 不是 unknown_deck")
        }
        const ownDeck = flag(args, "deck")
        const oppDeck = kind === "single" ? flag(args, "opponent-deck") : ""
        const plans = Array.from({ length: count }, (_, index) => candidatePlan(
          example,
          kind,
          ownDeck,
          oppDeck,
          index,
          mode !== "identical",
        ))
        await writeJson(out, plans[0])
        // 真实 CLI 的候选路径是 one-shot，**不写** <out>.harness.json（只有 harness 路径写）⇒
        // fixture 也不写，测试因此覆盖准入闸的 one-shot 分支。
        if (mode !== "no-sidecar") {
          await writeJson(out + ".candidate-review.json", {
            version: "CandidateReviewV1",
            candidateCount: count,
            choice: 0,
            candidates: plans.map((plan, index) => ({
              index,
              archetype: "route-" + String(index),
              planId: plan.planId,
              mechanisms: ["opening", "rules"],
              diffs: Array.from({ length: index }, (_, prior) => ({
                against: prior,
                ok: true,
                opening: 1,
                rules: 1,
                issues: [],
              })),
            })),
            differentiation: "test fixture",
          })
          await writeJson(out + ".alternates.json", {
            version: "PlanAlternatesV1",
            deckCode: ownDeck,
            chosenIndex: 0,
            candidates: plans.map((plan, index) => ({
              index,
              archetype: "route-" + String(index),
              reviewNote: "",
              adoptedUnits: [],
              plan,
            })),
          })
        }
        await validateArtifact?.()
        markDone(ctx.state, key)
        await saveState(ctx.statePath, ctx.state)
        return true
      } catch (e) {
        recordFailure(ctx.state, key, "author", e instanceof Error ? e.message : String(e))
        await saveState(ctx.statePath, ctx.state)
        return false
      }
    }
  }

  async function runCandidateAuthor(mode: CandidateMode, authorCandidates: number | undefined): Promise<{
    ctx: AuthorContext
    calls: Call[]
  }> {
    const root = await mkdtemp(join(tmpdir(), "tournament-candidates-"))
    process.env[MODEL.apiKeyEnv] = "test-only-key"
    const example = await loadExamplePlan()
    const ctx = await makeCtx(root, 1)
    // makeCtx 显式给 legacy 1（编排用例的口径）；这里 undefined 表示"配置里没有该键"，
    // 用来验**运行期缺省 = 2**（正式路径），因此必须把该键删掉而不是留着 1。
    if (authorCandidates === undefined) delete ctx.config.authorCandidates
    else ctx.config.authorCandidates = authorCandidates
    const calls: Call[] = []
    const compose = makeRunLlm({ calls, example, composeMode: "ok" })
    await authorProducer(ctx, {
      runLlm: makeCandidateRunLlm({ calls, example, compose, mode, count: authorCandidates ?? 2 }),
      retryDelayMs: 0,
    })
    return { ctx, calls }
  }

  it("缺省 = 正式双候选（B1 正式路径不得缺省单稿）：不带 authorCandidates 也发 --candidates 2", async () => {
    const { calls } = await runCandidateAuthor("distinct", undefined)
    const authorCalls = calls.filter((c) => c.script === "plan:author")
    expect(authorCalls.length).toBeGreaterThan(0)
    for (const call of authorCalls) {
      expect(flag(call.args, "candidates")).toBe("2")
      expect(flag(call.args, "candidate-differentiation")).toBe("on")
      expect(flag(call.args, "turns")).toBe("1")
    }
    // 缺省 = 2（正式）；显式 1 = legacy 单稿；3 = 三候选
    expect(authorCandidateCountOf({} as TournamentConfig)).toBe(2)
    expect(authorCandidateCountOf({ authorCandidates: 1 } as TournamentConfig)).toBe(1)
    expect(authorCandidateCountOf({ authorCandidates: 3 } as TournamentConfig)).toBe(3)
  })

  it("显式 authorCandidates=1 = legacy 单稿：不带 --candidates、轮次走 harness（复现历史批次专用）", async () => {
    const { calls } = await runCandidateAuthor("distinct", 1)
    const authorCalls = calls.filter((c) => c.script === "plan:author")
    expect(authorCalls.length).toBeGreaterThan(0)
    for (const call of authorCalls) {
      expect(call.args).not.toContain("--candidates")
      expect(call.args).not.toContain("--candidate-differentiation")
      // legacy 仍跑 harness 轮次（General 固定 4；Single 走 harnessTurnsArgsOf 缺省 4）
      expect(flag(call.args, "turns")).toBe("4")
    }
  })

  it("authorCandidates=2：author 子进程带 --candidates 2 + differentiation on + 强制 one-shot", async () => {
    const { ctx, calls } = await runCandidateAuthor("distinct", 2)
    const authorCalls = calls.filter((c) => c.script === "plan:author")
    expect(authorCalls).toHaveLength(2)
    for (const call of authorCalls) {
      expect(flag(call.args, "candidates")).toBe("2")
      expect(flag(call.args, "candidate-differentiation")).toBe("on")
      expect(flag(call.args, "turns")).toBe("1")
      expect(flag(call.args, "repair")).toBe("1")
    }
    // 两个 author 单元（general / single）都通过多候选准入并置 done
    expect(ctx.state.done[keyOf("general", "0")]).toBe(true)
    expect(ctx.state.done[keyOf("single", "0-vs-0")]).toBe(true)
    expect(ctx.state.failures).toHaveLength(0)
    const review = JSON.parse(
      await readFile(join(ctx.outRoot, "plans", MODEL.name, ENV_LABEL, "general.0.r0.json.candidate-review.json"), "utf-8"),
    ) as { candidateCount: number; candidates: unknown[] }
    expect(review.candidateCount).toBe(2)
    expect(review.candidates).toHaveLength(2)
  })

  it("authorCandidates=2：单稿（无 candidate-review 旁档）被拒收，单元不置 done 且记 failure", async () => {
    const { ctx } = await runCandidateAuthor("no-sidecar", 2)
    expect(ctx.state.done[keyOf("general", "0")]).toBeUndefined()
    const failure = ctx.state.failures.find((f) => f.key === keyOf("general", "0"))
    expect(failure).toBeDefined()
    expect(failure?.error).toContain("candidate-review")
  })

  it("authorCandidates=2：两份候选实为同一份计划（只换名）被重算判据拒收", async () => {
    const { ctx } = await runCandidateAuthor("identical", 2)
    expect(ctx.state.done[keyOf("general", "0")]).toBeUndefined()
    const failure = ctx.state.failures.find((f) => f.key === keyOf("general", "0"))
    expect(failure).toBeDefined()
    expect(failure?.error).toContain("机制化差异重算未通过")
  })

  it("配置面：authorCandidates 1..4 通过校验并落 resolved；0/5/非整数 fail-fast", async () => {
    const example = JSON.parse(
      await readFile(join(PKG_ROOT, "examples/tournament.example.json"), "utf-8"),
    ) as Record<string, unknown>
    const withCandidates = (value: unknown): Record<string, unknown> => ({ ...example, authorCandidates: value })
    const resolved = resolveTournamentConfig(withCandidates(2))
    expect(resolved.config.authorCandidates).toBe(2)
    // 模板（examples/tournament.example.json）现在显式写正式路径 2；缺键时 resolve 不改写配置
    // （运行期缺省由 authorCandidateCountOf 兜到 2，见 B1 收尾 t31）
    expect(resolveTournamentConfig(example).config.authorCandidates).toBe(2)
    const withoutKey = { ...example } as Record<string, unknown>
    delete withoutKey.authorCandidates
    expect(resolveTournamentConfig(withoutKey).config.authorCandidates).toBeUndefined()
    for (const bad of [0, 5, 1.5, "2"]) {
      expect(() => resolveTournamentConfig(withCandidates(bad))).toThrow(/authorCandidates/)
    }
  })

  it("candidateReviewIssues：数量/选择/差异三类缺陷各自可判（纯函数）", () => {
    const ok = (planIds: string[], count: number, diffOk: boolean) => ({
      version: "CandidateReviewV1",
      candidateCount: count,
      choice: 0,
      candidates: planIds.map((planId, index) => ({
        index,
        planId,
        mechanisms: ["opening", "rules"],
        diffs: Array.from({ length: index }, (_, prior) => ({ against: prior, ok: diffOk, issues: diffOk ? [] : ["opening: 0 substantive leaves"] })),
      })),
    })
    expect(candidateReviewIssues(ok(["a", "b"], 2, true), 2)).toEqual([])
    expect(candidateReviewIssues(ok(["a"], 2, true), 2).join("; ")).toContain("candidates 条目")
    expect(candidateReviewIssues(ok(["a", "b"], 2, false), 2).join("; ")).toContain("机制化差异未通过")
    expect(candidateReviewIssues(ok(["a", "a"], 2, true), 2).join("; ")).toContain("planId")
    const outOfRange = { ...ok(["a", "b"], 2, true), choice: 5 }
    expect(candidateReviewIssues(outOfRange, 2).join("; ")).toContain("choice")
  })
})

describe("V2 策略透传与并发放开", () => {
  it("resolveTournamentConfig：校验 strategyForm / optionSequences 及跨字段互斥", async () => {
    const example = JSON.parse(
      await readFile(join(PKG_ROOT, "examples/tournament.example.json"), "utf-8"),
    ) as Record<string, unknown>

    const base = resolveTournamentConfig(example)
    expect(base.config.strategyForm).toBeUndefined()
    expect(base.config.optionSequences).toBeUndefined()

    const v2On = resolveTournamentConfig({ ...example, strategyForm: "v2", optionSequences: "on" })
    expect(v2On.config.strategyForm).toBe("v2")
    expect(v2On.config.optionSequences).toBe("on")

    const v2Off = resolveTournamentConfig({ ...example, strategyForm: "v2", optionSequences: "off" })
    expect(v2Off.config.strategyForm).toBe("v2")
    expect(v2Off.config.optionSequences).toBe("off")

    expect(() => resolveTournamentConfig({ ...example, strategyForm: "v3" })).toThrow(/strategyForm/)
    expect(() => resolveTournamentConfig({ ...example, optionSequences: "yes" })).toThrow(/optionSequences/)
    expect(() => resolveTournamentConfig({ ...example, optionSequences: "on" })).toThrow(/strategyForm="v2"/)
    expect(() => resolveTournamentConfig({ ...example, strategyForm: "v1", optionSequences: "on" })).toThrow(/strategyForm="v2"/)
  })

  it("battleConcurrencyOf：缺省 4，显式大值（16 / 32）不被截断在 8", () => {
    const minCfg = (concurrency?: number): TournamentConfig => ({
      models: [],
      environments: [],
      gamesPerCell: 1,
      rounds: 1,
      evidenceScope: "own-generations",
      seedBase: 7,
      outRoot: "output/x",
      gameArchive: { stateLogSample: 0 },
      ...(concurrency !== undefined ? { concurrency } : {}),
    })
    expect(battleConcurrencyOf(minCfg())).toBe(4)
    expect(battleConcurrencyOf(minCfg(16))).toBe(16)
    expect(battleConcurrencyOf(minCfg(32))).toBe(32)
  })

  it("resolvedSnapshotOf：显式写入 strategyForm / optionSequences，缺省不写", () => {
    const baseCfg: TournamentConfig = {
      models: [],
      environments: [],
      gamesPerCell: 1,
      rounds: 1,
      evidenceScope: "own-generations",
      seedBase: 7,
      outRoot: "output/x",
      gameArchive: { stateLogSample: 0 },
    }
    const baseSnap = resolvedSnapshotOf({ config: baseCfg, envs: [] }, "t.json", "2026-11-26T00:00:00.000Z")
    expect(baseSnap).not.toHaveProperty("strategyForm")
    expect(baseSnap).not.toHaveProperty("optionSequences")

    const v2Snap = resolvedSnapshotOf(
      { config: { ...baseCfg, strategyForm: "v2", optionSequences: "on" }, envs: [] },
      "t.json",
      "2026-11-26T00:00:00.000Z",
    )
    expect(v2Snap.strategyForm).toBe("v2")
    expect(v2Snap.optionSequences).toBe("on")
  })

  it("authorProducer：V2 配置向 General/Single 透传 --strategy-form v2 --option-sequences on 且保留 --turns >= 3；未设时不传", async () => {
    const example = await loadExamplePlan()
    const runWith = async (v2: boolean): Promise<Call[]> => {
      const root = await mkdtemp(join(tmpdir(), "tournament-v2-"))
      try {
        const ctx = await makeCtx(root, 1)
        if (v2) {
          ctx.config.strategyForm = "v2"
          ctx.config.optionSequences = "on"
        }
        const calls: Call[] = []
        await authorProducer(ctx, {
          retryDelayMs: 0,
          runLlm: makeRunLlm({ calls, example, composeMode: "ok" }),
        })
        return calls
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    }

    const v2Calls = await runWith(true)
    const authorV2 = v2Calls.filter((c) => c.script === "plan:author")
    expect(authorV2).toHaveLength(2)
    for (const call of authorV2) {
      expect(flag(call.args, "strategy-form")).toBe("v2")
      expect(flag(call.args, "option-sequences")).toBe("on")
      expect(Number(flag(call.args, "turns"))).toBeGreaterThanOrEqual(3)
    }

    const v1Calls = await runWith(false)
    const authorV1 = v1Calls.filter((c) => c.script === "plan:author")
    expect(authorV1).toHaveLength(2)
    for (const call of authorV1) {
      expect(call.args).not.toContain("--strategy-form")
      expect(call.args).not.toContain("--option-sequences")
    }
  })
})
