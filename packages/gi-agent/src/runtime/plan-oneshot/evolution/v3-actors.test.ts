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
 * v3-actors 的黑盒契约测试：**不真起 CLI、不联网、不付费**。
 *
 * `createV3Actors` 的命令传输被换成 mock（逐条记录真实 argv/env，并按阶段就地写产物文件），
 * 因此这里验证的是"生产适配器真的会这么调 CLI、真的只采纳验收过的产物"：
 * 1. argv/env 逐项对齐（牌组、版本、模型、预算环境、显式 seed/metric 冻结事实）；
 * 2. 父进程配置/池身份/参照路径不进 argv；
 * 3. 产物侧走**真实** IO 与**真实** loader（`writePortfolioManifest` +
 *    `loadPortfolioWithValidation`），验收失败一律抛错且不留可采纳产物；
 * 4. 试验区干净性（已存在目录/产物 ⇒ 拒，且不起子进程）。
 */

import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { BudgetLedger, V3_BUDGET_DIR_ENV } from "./v3-budget.js"
import {
  acceptV3PortfolioArtifact,
  buildV3ChildEnv,
  createV3Actors,
  redactV3Secrets,
  v3ActorModelOf,
  v3ActorOpponentsOf,
  v3AuthorCliArgs,
  v3AuthorTurnsOf,
  v3FastReviseCliArgs,
  v3GenerationManifestPath,
  v3PortfolioLayersOf,
  v3SlowReviseCliArgs,
  v3VerifiedContentRejectionOf,
  V3_ACTOR_DEFAULT_MAX_TOKENS,
  V3_AUTHOR_TURNS,
  V3_AUTHOR_STAGE_DIRNAME,
  V3_AUTHOR_TAG,
  V3ActorError,
  type CreateV3ActorsOptions,
  type V3Command,
  type V3CommandResult,
  type V3CommandTransport,
} from "./v3-actors.js"
import type { PlanPortfolioV1 } from "../portfolio.js"
import { reserveV3Output } from "../v3-output.js"
import { portfolioTagOf } from "../cli/reflect-portfolio.js"
import type { GamePlanV1 } from "../game-plan-v1.js"
import { computePlanId, type PlanIdInput } from "../validate.js"
import type { V3ConfigV1 } from "./v3-config.js"
import { v3EffectiveModelBudgetsOf } from "./v3-config.js"
import type { V3Path } from "./v3-cycle.js"

// ── 固定事实 ──────────────────────────────────────────────────────────────

/** 己方卡组（与三个对手卡组互不相同；全部经 assets-manager 解码校验过 3 角色 / 30 牌） */
const OWN_DECK = "BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB"
const OPP_DECK_A = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"
const OPP_DECK_B = "AnDgyQkMApCw24gOCJCA6Z0OCaDQ6rMOC9Aw9rgPC9CA/rsQCyGwC7wQC7HAD8cQDPAA"
const GAME_VERSION = "v6.6.0"
const MODEL_NAME = "fixture-model-20260101"
const MODEL_MAX_TOKENS = 4096
const API_KEY = "sk-fixture-0123456789abcdef"

/** 参照/训练冻结树的路径：这些**绝不能**出现在子进程 argv 里 */
const REF_PLAN_PATHS = ["refs/ref-a.plan.json", "refs/ref-b.plan.json"] as const
const TRAIN_PLAN_PATHS = ["train/a1.plan.json", "train/a2.plan.json", "train/b1.plan.json"] as const

function makeConfig(overrides: Partial<V3ConfigV1> = {}): V3ConfigV1 {
  return {
    schema: "plan-evolution-v3/1",
    runId: "run-v3-actors-test",
    arm: "v3-mental",
    gameVersion: GAME_VERSION,
    rounds: 1,
    deckCode: OWN_DECK,
    outDir: "output/v3",
    seedPoolsPath: "configs/seed-pools.json",
    publicOpponents: [
      { id: "ref-a", deckCode: OPP_DECK_A, planPath: REF_PLAN_PATHS[0], planId: "aaaaaaaaaaa1" },
      { id: "ref-b", deckCode: OPP_DECK_B, planPath: REF_PLAN_PATHS[1], planId: "aaaaaaaaaaa2" },
    ],
    // 三棵训练树、两个唯一牌组（组内同牌组 ⇒ 只该起草一棵 Single）
    evolutionOpponents: [
      {
        id: "train-a",
        opponents: [
          { id: "train-1", deckCode: OPP_DECK_A, planPath: TRAIN_PLAN_PATHS[0], planId: "bbbbbbbbbbb1" },
          { id: "train-2", deckCode: OPP_DECK_A, planPath: TRAIN_PLAN_PATHS[1], planId: "bbbbbbbbbbb2" },
        ],
      },
      {
        id: "train-b",
        opponents: [{ id: "train-3", deckCode: OPP_DECK_B, planPath: TRAIN_PLAN_PATHS[2], planId: "bbbbbbbbbbb3" }],
      },
    ],
    crn: { gamesPerOpponentPerRound: 2, seedsFromEvidencePool: true },
    caps: { games: 4096, calls: 4096, tokens: 40_000_000 },
    models: { author: { model: MODEL_NAME, maxTokens: MODEL_MAX_TOKENS } },
    metrics: { setPath: "configs/metric-set.json", metricIds: ["hp_adv_r1", "intent_cover_r1"] },
    ...overrides,
  }
}

// ── 计划产物（合法 GamePlanV2 最小形态；版本/牌组/对手假设可切换）────────────────

function makePlan(input: {
  opponent: { kind: "unknown_deck" } | { kind: "known_deck"; deckCode: string }
  version?: "GamePlanV1" | "GamePlanV2"
  priority?: number
}): GamePlanV1 {
  const version = input.version ?? "GamePlanV2"
  const base = {
    version,
    planId: "",
    parentPlanId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    author: "fixture",
    context: { gameVersion: GAME_VERSION, deckCode: OWN_DECK, opponent: input.opponent },
    predictions: { winRateEstimate: 0.5, expectedRounds: 5, confidence: 0.5, keyThreats: ["fixture"] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules: [
      {
        priority: input.priority ?? 50,
        when: [{ field: "round", op: ">=", value: 1 }],
        then: { action_case: "declareEnd" },
        reason: "fixture 收尾规则",
      },
    ],
    ...(version === "GamePlanV2"
      ? {
        intents: [
          {
            id: "setup",
            entry_priority: 100,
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
      }
      : {}),
    fallback: { policy: "conservative" },
  }
  const plan = { ...base, planId: computePlanId(base as unknown as PlanIdInput) }
  return plan as unknown as GamePlanV1
}

// ── 测试台 ────────────────────────────────────────────────────────────────

interface Harness {
  readonly root: string
  readonly workspaceRoot: string
  readonly budgetDir: string
  readonly runDir: string
  readonly authorDir: string
  readonly commands: V3Command[]
  options(overrides?: Partial<CreateV3ActorsOptions>): CreateV3ActorsOptions
}

const cleanup: string[] = []

async function makeHarness(handler: (command: V3Command) => Promise<V3CommandResult | void>): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "v3-actors-"))
  cleanup.push(root)
  const workspaceRoot = join(root, "workspace")
  const budgetDir = join(root, "budget")
  const runDir = join(root, "run")
  for (const dir of [workspaceRoot, budgetDir, runDir]) await mkdir(dir, { recursive: true })
  // 冻结配置只需存在（本模块只做存在性前置；内容语义归各 CLI）
  await mkdir(join(workspaceRoot, "configs"), { recursive: true })
  await writeFile(join(workspaceRoot, "configs", "seed-pools.json"), "{}\n", "utf-8")
  await writeFile(join(workspaceRoot, "configs", "metric-set.json"), "{}\n", "utf-8")
  await BudgetLedger.init({ dir: budgetDir, maxCalls: 64, maxTokens: 1_000_000 })
  const commands: V3Command[] = []
  const transport: V3CommandTransport = async (command) => {
    commands.push(command)
    const outcome = await handler(command)
    return outcome ?? { code: 0, stdout: "", stderr: "" }
  }
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "",
    OPENAI_BASE_URL: "https://endpoint.fixture.invalid/v1",
    OPENAI_API_KEY: API_KEY,
    OPENAI_MODEL: "should-be-overridden",
  }
  return {
    root,
    workspaceRoot,
    budgetDir,
    runDir,
    authorDir: join(runDir, V3_AUTHOR_STAGE_DIRNAME),
    commands,
    options: (overrides = {}) => ({
      config: makeConfig(),
      workspaceRoot,
      budgetDir,
      runDir,
      transport,
      gnxPath: join(root, "repo", "packages", "config", "bin", "gnx.mjs"),
      cwd: join(root, "repo", "packages", "gi-agent"),
      env,
      ...overrides,
    }),
  }
}

function flagValue(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag)
  return index >= 0 ? args[index + 1] : undefined
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf-8")
}

/** 让 mock 在 `--out`/`--portfolio` 方向写出**生产落盘名**的产物 */
async function landPortfolio(input: {
  outDir: string
  tag: string
  general: GamePlanV1
  singles: ReadonlyArray<{ label: string; opponentDeckCode: string; plan: GamePlanV1 }>
}): Promise<PlanPortfolioV1> {
  const generalRef = `plans/general.${input.tag}.json`
  await writeJson(join(input.outDir, generalRef), input.general)
  const singles: PlanPortfolioV1["singles"] = []
  for (const single of input.singles) {
    const planRef = `plans/single.${single.label}.${input.tag}.json`
    await writeJson(join(input.outDir, planRef), single.plan)
    singles.push({ label: single.label, opponentDeckCode: single.opponentDeckCode, planRef })
  }
  const manifest: PlanPortfolioV1 = {
    version: "PlanPortfolioV1",
    generalPlan: generalRef,
    singles,
    lineage: {
      generalId: input.general.planId,
      singles: Object.fromEntries(input.singles.map((single) => [single.label, single.plan.planId])),
    },
  }
  await writeJson(join(input.outDir, v3Basename(v3GenerationManifestPath(input.outDir, input.tag))), manifest)
  return manifest
}

function v3Basename(path: string): string {
  return path.split(/[\\/]/).pop() ?? path
}

/**
 * 像真实 CLI 那样 reserve：EEXIST 不是"传输层异常"，而是**进程以非 0 退出**并把 EEXIST
 * 打到 stderr（生产 CLI 的 `reserveV3Output` 抛出后被 main 的 catch 转成 exit 1）。
 */
async function reserveLikeCli(path: string, kind: "file" | "directory"): Promise<V3CommandResult | null> {
  try {
    await reserveV3Output(path, kind)
    return null
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { code: 1, stdout: "", stderr: `plan:author failed: ${message}` }
  }
}

/**
 * 默认 mock：按阶段写"合法"产物（General → Singles → revise 的 portfolio.r<N>.json）。
 *
 * **faithfulness 是硬要求**：author 与 revise 分支都先调**真** `reserveV3Output`（生产 CLI
 * 在 `--evolution-v3` 下用的就是它），所以"两个 stage 共用父目录"这类设计错误会在测试里
 * 以 EEXIST 暴露，而不是被 mock 的 `mkdir(recursive)` 抹平。
 */
function defaultHandler(): (command: V3Command) => Promise<V3CommandResult | void> {
  return async (command) => {
    if (command.stage === "author-general") {
      const out = flagValue(command.args, "--out")!
      // 生产：reserveV3Output(args.out, "file")（对 --out 的**直属目录**排他）
      const refused = await reserveLikeCli(out, "file")
      if (refused !== null) return refused
      await writeJson(out, makePlan({ opponent: { kind: "unknown_deck" } }))
      return
    }
    if (command.stage === "author-single") {
      const out = flagValue(command.args, "--out")!
      const opponentDeckCode = flagValue(command.args, "--opponent-deck")!
      const refused = await reserveLikeCli(out, "file")
      if (refused !== null) return refused
      await writeJson(out, makePlan({ opponent: { kind: "known_deck", deckCode: opponentDeckCode } }))
      return
    }
    // revise：按 --portfolio 的父代层集合重写同一组层（牌组绑定不变）
    const outDir = flagValue(command.args, "--out")!
    const tag = flagValue(command.args, "--tag") ?? `r${flagValue(command.args, "--round")}`
    // 生产：rewrite / reflect(portfolio) 对 --out 目录本身排他
    const refused = await reserveLikeCli(outDir, "directory")
    if (refused !== null) return refused
    const parent = JSON.parse(await readFile(flagValue(command.args, "--portfolio")!, "utf-8")) as PlanPortfolioV1
    const singles = []
    for (const entry of parent.singles) {
      singles.push({
        label: entry.label ?? entry.opponentDeckCode,
        opponentDeckCode: entry.opponentDeckCode,
        plan: makePlan({ opponent: { kind: "known_deck", deckCode: entry.opponentDeckCode }, priority: 60 }),
      })
    }
    await landPortfolio({ outDir, tag, general: makePlan({ opponent: { kind: "unknown_deck" }, priority: 60 }), singles })
    return
  }
}

beforeEach(() => {
  cleanup.length = 0
})

afterEach(async () => {
  for (const dir of cleanup.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function expectV3ActorError(promise: Promise<unknown>, code: V3ActorError["code"]): Promise<V3ActorError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(V3ActorError)
    const typed = error as V3ActorError
    expect(typed.code).toBe(code)
    return typed
  }
  throw new Error(`expected V3ActorError(${code}) but the call resolved`)
}

// ── ① 纯函数面：对手去重 / 模型 / argv ─────────────────────────────────────

describe("v3ActorOpponentsOf", () => {
  it("多组对手只按唯一对手牌组展开，label 取该牌组第一个对手 id", () => {
    const opponents = v3ActorOpponentsOf(makeConfig())
    expect(opponents.map((opponent) => opponent.label)).toEqual(["train-1", "train-3"])
    expect(opponents.map((opponent) => opponent.deckCode)).toEqual([OPP_DECK_A, OPP_DECK_B])
    // 同牌组的第二棵树只记审计 id，不会多起草一棵 Single
    expect(opponents[0]!.opponentIds).toEqual(["train-1", "train-2"])
  })

  it("没有训练对手 / label 冲突 ⇒ 拒（不静默退化）", () => {
    expect(() => v3ActorOpponentsOf(makeConfig({ evolutionOpponents: [] }))).toThrow(/evolutionOpponents/)
    const duplicated = makeConfig({
      evolutionOpponents: [
        { id: "g1", opponents: [{ id: "dup", deckCode: OPP_DECK_A, planPath: "x.json", planId: "ccccccccccc1" }] },
        { id: "g2", opponents: [{ id: "dup", deckCode: OPP_DECK_B, planPath: "y.json", planId: "ccccccccccc2" }] },
      ],
    })
    expect(() => v3ActorOpponentsOf(duplicated)).toThrow(/label/)
  })
})

describe("v3ActorModelOf", () => {
  it("reflect/rewrite 缺省回退 author，maxTokens 缺省给显式上限", () => {
    const config = makeConfig({ models: { author: { model: MODEL_NAME } } })
    expect(v3ActorModelOf(config, "author")).toEqual({ role: "author", model: MODEL_NAME, maxTokens: V3_ACTOR_DEFAULT_MAX_TOKENS })
    expect(v3ActorModelOf(config, "rewrite")).toEqual({ role: "rewrite", model: MODEL_NAME, maxTokens: V3_ACTOR_DEFAULT_MAX_TOKENS })
  })

  it("空模型名 / 非法 maxTokens ⇒ 构造期就拒", () => {
    expect(() => v3ActorModelOf(makeConfig({ models: { author: { model: "  " } } }), "author")).toThrow(V3ActorError)
    expect(() => v3ActorModelOf(makeConfig({ models: { author: { model: MODEL_NAME, maxTokens: 0 } } }), "author")).toThrow(/maxTokens/)
  })
})

describe("v3AuthorTurnsOf", () => {
  it("缺省 9、可配 12、低于下限 3 构造期就拒", () => {
    expect(V3_AUTHOR_TURNS).toBe(9)
    expect(v3AuthorTurnsOf(makeConfig())).toBe(9)
    expect(v3AuthorTurnsOf(makeConfig({ authorTurns: 12 }))).toBe(12)
    expect(() => v3AuthorTurnsOf(makeConfig({ authorTurns: 2 }))).toThrow(/authorTurns 必须是 ≥3 的整数/)
    expect(() => v3AuthorTurnsOf(makeConfig({ authorTurns: 2.5 }))).toThrow(/authorTurns/)
  })

  it("思考上限缺省保持 65536（不为省 token 压低；思考 token 计入输出）", () => {
    expect(V3_ACTOR_DEFAULT_MAX_TOKENS).toBe(65536)
    expect(v3ActorModelOf(makeConfig({ models: { author: { model: MODEL_NAME } } }), "author").maxTokens).toBe(65536)
  })

  it("回执里的生效预算与 actor 实际用的模型/上限逐角色一致（防两套解析漂移）", () => {
    const config = makeConfig({ authorTurns: 12, models: { author: { model: MODEL_NAME, maxTokens: 24576 } } })
    const budgets = v3EffectiveModelBudgetsOf(config)
    for (const budget of budgets) {
      const used = v3ActorModelOf(config, budget.role)
      expect({ role: budget.role, model: used.model, maxTokens: used.maxTokens })
        .toEqual({ role: budget.role, model: budget.model, maxTokens: budget.maxTokens })
    }
  })
})

describe("argv 构造", () => {
  const model = { role: "author" as const, model: MODEL_NAME, maxTokens: MODEL_MAX_TOKENS }

  it("General 起草：--unknown + 显式 V3 前置条件 + 显式模型与上限", () => {
    const args = v3AuthorCliArgs({ deckCode: OWN_DECK, gameVersion: GAME_VERSION, model, outPath: "/tmp/plans/general.r0.json" })
    expect(flagValue(args, "--deck")).toBe(OWN_DECK)
    expect(args).toContain("--unknown")
    expect(args).toContain("--evolution-v3")
    expect(flagValue(args, "--sequence-fields")).toBe("on")
    expect(flagValue(args, "--option-sequences")).toBe("off")
    // 起草缺省 9 轮（不是 3）：三轮只够"声明→草稿→定稿"各一次，没有纠错余量
    expect(flagValue(args, "--turns")).toBe(String(V3_AUTHOR_TURNS))
    expect(flagValue(args, "--turns")).toBe("9")
    expect(flagValue(args, "--game-version")).toBe(GAME_VERSION)
    expect(flagValue(args, "--model")).toBe(MODEL_NAME)
    expect(flagValue(args, "--max-tokens")).toBe(String(MODEL_MAX_TOKENS))
    expect(flagValue(args, "--out")).toBe("/tmp/plans/general.r0.json")
    expect(args).not.toContain("--general-plan")
    expect(args).not.toContain("--opponent-deck")
  })

  it("authorTurns 可配：显式 12 原样透传；低于下限 3 构造 argv 时就拒", () => {
    const twelve = v3AuthorCliArgs({ deckCode: OWN_DECK, gameVersion: GAME_VERSION, model, outPath: "/tmp/p.json", authorTurns: 12 })
    expect(flagValue(twelve, "--turns")).toBe("12")
    expect(() => v3AuthorCliArgs({ deckCode: OWN_DECK, gameVersion: GAME_VERSION, model, outPath: "/tmp/p.json", authorTurns: 2 }))
      .toThrow(/authorTurns 必须是 ≥3 的整数/)
    expect(() => v3AuthorCliArgs({ deckCode: OWN_DECK, gameVersion: GAME_VERSION, model, outPath: "/tmp/p.json", authorTurns: 2.5 }))
      .toThrow(/authorTurns/)
  })

  it("Single 起草：--general-plan + --opponent-deck，且不再带 --unknown", () => {
    const args = v3AuthorCliArgs({
      deckCode: OWN_DECK,
      gameVersion: GAME_VERSION,
      model,
      outPath: "/tmp/plans/single.train-1.r0.json",
      generalPlanPath: "/tmp/plans/general.r0.json",
      opponentDeckCode: OPP_DECK_A,
    })
    expect(flagValue(args, "--general-plan")).toBe("/tmp/plans/general.r0.json")
    expect(flagValue(args, "--opponent-deck")).toBe(OPP_DECK_A)
    expect(args).not.toContain("--unknown")
  })

  it("慢环 argv：run-dir/round/tag/seed-pools/metric-set/metric-ids/side 一次给全", () => {
    const args = v3SlowReviseCliArgs({
      parentManifestPath: "/run/author/portfolio.r0.json",
      outDir: "/run/r1/proposal",
      tag: "r1",
      round: 1,
      runDirs: ["/evidence/e1-a", "/evidence/e1-b"],
      seedPoolsPath: "/workspace/configs/seed-pools.json",
      metricSetPath: "/workspace/configs/metric-set.json",
      metricIds: ["hp_adv_r1", "intent_cover_r1"],
      model,
    })
    expect(args).toContain("--evolution-v3")
    expect(flagValue(args, "--portfolio")).toBe("/run/author/portfolio.r0.json")
    expect(flagValue(args, "--out")).toBe("/run/r1/proposal")
    expect(flagValue(args, "--tag")).toBe("r1")
    expect(flagValue(args, "--round")).toBe("1")
    expect(flagValue(args, "--side")).toBe("0")
    expect(flagValue(args, "--run-dir")).toBe("/evidence/e1-a,/evidence/e1-b")
    expect(flagValue(args, "--seed-pools")).toBe("/workspace/configs/seed-pools.json")
    expect(flagValue(args, "--metric-set")).toBe("/workspace/configs/metric-set.json")
    expect(flagValue(args, "--metric-ids")).toBe("hp_adv_r1,intent_cover_r1")
    expect(flagValue(args, "--model")).toBe(MODEL_NAME)
    expect(flagValue(args, "--max-tokens")).toBe(String(MODEL_MAX_TOKENS))
    // 快环专属旗标不得出现在慢环
    expect(args).not.toContain("--patch")
  })

  it("快环 argv：默认 --turns 8，可显式覆盖并拒绝低于 3 的值", () => {
    const args = v3FastReviseCliArgs({
      parentManifestPath: "/run/author/portfolio.r0.json",
      outDir: "/run/r1/proposal",
      tag: "r1",
      round: 1,
      runDirs: ["/evidence/e1-a"],
      seedPoolsPath: "/workspace/configs/seed-pools.json",
      metricSetPath: "/workspace/configs/metric-set.json",
      metricIds: ["hp_adv_r1"],
      model,
    })
    expect(args).toContain("--patch")
    expect(flagValue(args, "--turns")).toBe("8")
    expect(flagValue(v3FastReviseCliArgs({
      parentManifestPath: "/run/author/portfolio.r0.json",
      outDir: "/run/r1/proposal",
      tag: "r1",
      round: 1,
      runDirs: ["/evidence/e1-a"],
      seedPoolsPath: "/workspace/configs/seed-pools.json",
      metricSetPath: "/workspace/configs/metric-set.json",
      metricIds: ["hp_adv_r1"],
      model,
      fastTurns: 12,
    }), "--turns")).toBe("12")
    expect(() => v3FastReviseCliArgs({
      parentManifestPath: "/run/author/portfolio.r0.json",
      outDir: "/run/r1/proposal",
      tag: "r1",
      round: 1,
      runDirs: ["/evidence/e1-a"],
      seedPoolsPath: "/workspace/configs/seed-pools.json",
      metricSetPath: "/workspace/configs/metric-set.json",
      metricIds: ["hp_adv_r1"],
      model,
      fastTurns: 2,
    })).toThrow(/fastTurns/)
    expect(flagValue(args, "--evidence")).toBe("engine-only")
    expect(flagValue(args, "--sequence-fields")).toBe("on")
    expect(flagValue(args, "--option-sequences")).toBe("off")
    expect(flagValue(args, "--round")).toBe("1")
    expect(flagValue(args, "--side")).toBe("0")
    expect(flagValue(args, "--tag")).toBeUndefined() // reflect 用 --round 推 tag，没有 --tag
  })

  it("慢环 argv：默认 --turns 9，可覆盖且拒绝低于 3", () => {
    const base = {
      parentManifestPath: "/run/author/portfolio.r0.json",
      outDir: "/run/r1/proposal",
      tag: "r1",
      round: 1,
      runDirs: ["/evidence/e1-a"],
      seedPoolsPath: "/workspace/configs/seed-pools.json",
      metricSetPath: "/workspace/configs/metric-set.json",
      metricIds: ["hp_adv_r1"],
      model,
    }
    expect(flagValue(v3SlowReviseCliArgs(base), "--turns")).toBe("9")
    expect(flagValue(v3SlowReviseCliArgs({ ...base, rewriteTurns: 12 }), "--turns")).toBe("12")
    expect(() => v3SlowReviseCliArgs({ ...base, rewriteTurns: 2 })).toThrow(/rewriteTurns/)
  })

  it("证据目录带逗号 / 空列表 / 非法轮次 ⇒ 拒（不静默拆参数）", () => {
    const base = {
      parentManifestPath: "/p.json",
      outDir: "/o",
      tag: "r1",
      round: 1,
      seedPoolsPath: "/s.json",
      metricSetPath: "/m.json",
      metricIds: [],
      model: { role: "rewrite" as const, model: MODEL_NAME, maxTokens: MODEL_MAX_TOKENS },
    }
    expect(() => v3SlowReviseCliArgs({ ...base, runDirs: [] })).toThrow(/trainingDirs/)
    expect(() => v3SlowReviseCliArgs({ ...base, runDirs: ["/a,b"] })).toThrow(/逗号/)
    expect(() => v3SlowReviseCliArgs({ ...base, round: -1, runDirs: ["/a"] })).toThrow(/round/)
    expect(() => v3SlowReviseCliArgs({ ...base, runDirs: ["/a"], parentManifestPath: "" })).toThrow(/parentManifestPath/)
  })
})

describe("buildV3ChildEnv", () => {
  const model = { role: "author" as const, model: MODEL_NAME, maxTokens: MODEL_MAX_TOKENS }

  it("预算目录 + 钉死模型；不覆盖父进程的端点与凭据", () => {
    const env = buildV3ChildEnv({
      baseEnv: { OPENAI_BASE_URL: "https://e.invalid/v1", OPENAI_API_KEY: API_KEY, OPENAI_MODEL: "other" },
      budgetDir: "/budget",
      model,
    })
    expect(env[V3_BUDGET_DIR_ENV]).toMatch(/budget$/)
    expect(env.OPENAI_MODEL).toBe(MODEL_NAME)
    expect(env.OPENAI_BASE_URL).toBe("https://e.invalid/v1")
    expect(env.OPENAI_API_KEY).toBe(API_KEY)
  })

  it("缺端点/凭据 ⇒ implicit-provider（拒绝 .env 兜底的隐式换供应商）", () => {
    expect(() => buildV3ChildEnv({ baseEnv: { OPENAI_API_KEY: API_KEY }, budgetDir: "/budget", model })).toThrow(/隐式换供应商/)
    expect(() => buildV3ChildEnv({ baseEnv: { OPENAI_BASE_URL: "https://e.invalid/v1" }, budgetDir: "/budget", model })).toThrow(V3ActorError)
  })

  it("provider 映射：端点来自映射、凭据来自指定环境变量；未配置 ⇒ provider-not-configured", () => {
    const routed = { role: "author" as const, model: MODEL_NAME, maxTokens: MODEL_MAX_TOKENS, provider: "deepseek" }
    const env = buildV3ChildEnv({
      baseEnv: { DEEPSEEK_API_KEY: API_KEY },
      budgetDir: "/budget",
      model: routed,
      providers: { deepseek: { baseUrl: "https://api.example.invalid", apiKeyEnv: "DEEPSEEK_API_KEY" } },
    })
    expect(env.OPENAI_BASE_URL).toBe("https://api.example.invalid")
    expect(env.OPENAI_API_KEY).toBe(API_KEY)
    expect(() => buildV3ChildEnv({ baseEnv: {}, budgetDir: "/budget", model: routed })).toThrow(/provider/)
  })

  it("凭据打码：密钥值不出现在文本里", () => {
    expect(redactV3Secrets(`before ${API_KEY} after`, { OPENAI_API_KEY: API_KEY })).toBe("before [redacted:OPENAI_API_KEY] after")
  })
})

// ── ② author：真实 argv / 真实 IO / 真实 loader ────────────────────────────

describe("author()", () => {
  it("Singles 真并行：两个 Single 同时在飞（并发度 = 唯一牌组数）", async () => {
    const handler = defaultHandler()
    let inFlight = 0
    let maxInFlight = 0
    const harness = await makeHarness(async (command) => {
      if (command.stage === "author-single") {
        inFlight += 1
        maxInFlight = Math.max(maxInFlight, inFlight)
        await new Promise((resolve) => setTimeout(resolve, 30))
        inFlight -= 1
      }
      return handler(command)
    })
    await createV3Actors(harness.options()).author()
    expect(maxInFlight).toBe(2)
  })

  it("General 先行、Singles 按唯一牌组并行，产物过 loader 且 behaviorId 可复算", async () => {
    const harness = await makeHarness(defaultHandler())
    const actors = createV3Actors(harness.options())
    const artifact = await actors.author()

    // 子进程：1 个 General + 2 个 Single（三棵训练树、两个唯一牌组）
    expect(harness.commands.map((command) => command.stage)).toEqual(["author-general", "author-single", "author-single"])
    // 无 shell、node + gnx + CLI 逐字传参
    for (const command of harness.commands) {
      expect(command.file).toBe(process.execPath)
      expect(command.args[0]).toBe(join(harness.root, "repo", "packages", "config", "bin", "gnx.mjs"))
      expect(command.args[2]).toBe("--")
      expect(command.args[1]).toMatch(/run-plan-author\.(ts|js)$/)
      expect(command.cwd).toBe(join(harness.root, "repo", "packages", "gi-agent"))
      // 预算：每个子进程都拿到台账目录
      expect(command.env[V3_BUDGET_DIR_ENV]).toMatch(/budget$/)
      expect(command.env.OPENAI_MODEL).toBe(MODEL_NAME)
    }
    const generalFlags = harness.commands[0]!.args.slice(3)
    expect(flagValue(generalFlags, "--deck")).toBe(OWN_DECK)
    expect(flagValue(generalFlags, "--game-version")).toBe(GAME_VERSION)
    expect(flagValue(generalFlags, "--model")).toBe(MODEL_NAME)
    expect(flagValue(generalFlags, "--max-tokens")).toBe(String(MODEL_MAX_TOKENS))
    const generalDraft = join(harness.authorDir, "stages", "general", "draft.json")
    expect(flagValue(generalFlags, "--out")).toBe(generalDraft)
    expect(generalFlags).toContain("--unknown")

    const singleFlags = harness.commands.slice(1).map((command) => command.args.slice(3))
    expect(singleFlags.map((flags) => flagValue(flags, "--opponent-deck")).sort()).toEqual([OPP_DECK_A, OPP_DECK_B].sort())
    for (const flags of singleFlags) {
      // Single 的输入是**本次刚起草的** General 草稿
      expect(flagValue(flags, "--general-plan")).toBe(generalDraft)
      expect(flags).not.toContain("--unknown")
      // 每个 stage 独占目录（production 对 dirname(--out) 做 mkdir-exclusive）
      const out = flagValue(flags, "--out")!
      expect(out).toMatch(/[\\/]stages[\\/]single-[^\\/]+[\\/]draft\.json$/)
    }
    // 关键回归：三个 stage 的 --out 直属目录两两不同（共用就会 EEXIST）
    const stageDirs = harness.commands.map((command) => dirname(flagValue(command.args, "--out")!))
    expect(new Set(stageDirs).size).toBe(3)
    expect(stageDirs.some((dir) => dir === join(harness.authorDir, "plans"))).toBe(false)

    // 父进程配置 / 池身份 / 参照树路径不得进 argv
    const injected = harness.commands.flatMap((command) => command.args).join(" ")
    for (const path of [...REF_PLAN_PATHS, ...TRAIN_PLAN_PATHS]) expect(injected).not.toContain(path)
    expect(injected).not.toContain(harness.workspaceRoot)
    expect(injected).not.toContain("configs/seed-pools.json")
    expect(injected).not.toContain("ref-a")
    expect(injected).not.toContain("train-b")

    // 产物：代际 manifest + 当前指针，planRef 一律相对（manifest 所在目录解析）
    const manifestPath = artifact.portfolio
    expect(manifestPath).toBe(join(harness.authorDir, `portfolio.${V3_AUTHOR_TAG}.json`))
    const manifest = JSON.parse(await readFile(manifestPath, "utf-8")) as PlanPortfolioV1
    expect(manifest.version).toBe("PlanPortfolioV1")
    expect(manifest.generalPlan).toBe("plans/general.r0.json")
    expect(manifest.singles.map((single) => single.planRef)).toEqual(["plans/single.train-1.r0.json", "plans/single.train-3.r0.json"])
    expect(existsSync(join(harness.authorDir, "portfolio.json"))).toBe(true)

    // behaviorId 由装载后的语义层算出：同一份产物重复验收必须一致
    const reaccepted = await acceptV3PortfolioArtifact({ manifestPath, expectedGameVersion: GAME_VERSION })
    expect(reaccepted.artifact.behaviorId).toBe(artifact.behaviorId)
    expect(artifact.behaviorId).toMatch(/^[0-9a-f]{64}$/)
  })

  it("产物是 GamePlanV1 ⇒ 拒（V1 绝不采纳），且不写 manifest", async () => {
    const harness = await makeHarness(async (command) => {
      if (command.stage === "author-general") {
        await writeJson(flagValue(command.args, "--out")!, makePlan({ opponent: { kind: "unknown_deck" }, version: "GamePlanV1" }))
      }
      return { code: 0, stdout: "", stderr: "" }
    })
    const error = await expectV3ActorError(createV3Actors(harness.options()).author(), "plan-version")
    expect(error.message).toMatch(/GamePlanV2/)
    // 只在 General 上失败：Singles 一次都没起
    expect(harness.commands.map((command) => command.stage)).toEqual(["author-general"])
    expect(existsSync(join(harness.authorDir, `portfolio.${V3_AUTHOR_TAG}.json`))).toBe(false)
  })

  it("缺产物 ⇒ missing-artifact（不读、不猜、不补）", async () => {
    const harness = await makeHarness(async () => ({ code: 0, stdout: "OK", stderr: "" }))
    await expectV3ActorError(createV3Actors(harness.options()).author(), "missing-artifact")
  })

  it("退出码非 0 ⇒ command-failed，且错误只带打码后的尾部日志", async () => {
    const harness = await makeHarness(async () => ({
      code: 3,
      stdout: `boom ${API_KEY}\nline-2\nline-3`,
      stderr: "stdout tail only",
    }))
    const error = await expectV3ActorError(createV3Actors(harness.options()).author(), "command-failed")
    expect(error.message).toMatch(/author-general/)
    expect(error.message).toMatch(/退出码 3/)
    expect(error.message).not.toContain(API_KEY)
    expect(error.message).toContain("[redacted:OPENAI_API_KEY]")
  })

  it("超时 ⇒ command-timeout", async () => {
    const harness = await makeHarness(async () => ({ code: 0, stdout: "", stderr: "", timedOut: true }))
    await expectV3ActorError(createV3Actors(harness.options()).author(), "command-timeout")
  })

  it("非零 rewrite 仅凭明确内容耗尽旁档转 candidate-rejected；预算信号保持 command-failed", async () => {
    const handler = defaultHandler()
    const harness = await makeHarness(async (command) => {
      if (command.stage !== "rewrite") return handler(command)
      const outDir = flagValue(command.args, "--out")!
      await mkdir(outDir, { recursive: true })
      await writeFile(join(outDir, "rewrite.v3.failed.json"), JSON.stringify({ version: "RewriteV3FailureV1", adoptable: false, error: "rewrite:single:train failed (轮次耗尽且无任何通过校验的 draft)" }))
      return { code: 1, stdout: "", stderr: "plan:rewrite failed" }
    })
    const parent = await authorOnce(harness)
    const rejected = await expectV3ActorError(createV3Actors(harness.options()).revise({
      parent, path: "slow", round: 1, trainingDirs: ["/evidence/e1"], outDir: join(harness.runDir, "r1", "proposal"),
    }), "candidate-rejected")
    expect(rejected.message).toContain("轮次耗尽")
    expect(await v3VerifiedContentRejectionOf({ outDir: join(harness.runDir, "r1", "proposal"), stage: "rewrite", error: new Error("cny-limit: budget exhausted") })).toBeNull()
  })

  it("Single 失败会聚合上报，且不写 manifest", async () => {
    const handler = defaultHandler()
    const harness = await makeHarness(async (command) => {
      if (command.stage === "author-single" && flagValue(command.args, "--opponent-deck") === OPP_DECK_B) {
        return { code: 7, stdout: "single failed", stderr: "" }
      }
      return handler(command)
    })
    const error = await expectV3ActorError(createV3Actors(harness.options()).author(), "command-failed")
    expect(error.message).toMatch(/author-single/)
    expect(existsSync(join(harness.authorDir, `portfolio.${V3_AUTHOR_TAG}.json`))).toBe(false)
  })

  it("试验区已有旧产物 ⇒ stale-output，且一个子进程都不起", async () => {
    const harness = await makeHarness(defaultHandler())
    await writeJson(join(harness.authorDir, "plans", "general.r0.json"), makePlan({ opponent: { kind: "unknown_deck" } }))
    await expectV3ActorError(createV3Actors(harness.options()).author(), "stale-output")
    expect(harness.commands).toEqual([])
  })

  it("stage 目录已被占用 ⇒ stale-output（CLI 的 mkdir-exclusive 会 EEXIST，提前拦下）", async () => {
    const harness = await makeHarness(defaultHandler())
    await mkdir(join(harness.authorDir, "stages", "general"), { recursive: true })
    await expectV3ActorError(createV3Actors(harness.options()).author(), "stale-output")
    expect(harness.commands).toEqual([])
  })

  it("预算台账未初始化 ⇒ budget-not-initialized，且一个子进程都不起", async () => {
    const harness = await makeHarness(defaultHandler())
    const emptyBudget = join(harness.root, "budget-empty")
    await mkdir(emptyBudget, { recursive: true })
    await expectV3ActorError(createV3Actors(harness.options({ budgetDir: emptyBudget })).author(), "budget-not-initialized")
    expect(harness.commands).toEqual([])
  })

  it("父进程没给显式端点 ⇒ implicit-provider（绝不隐式换供应商）", async () => {
    const harness = await makeHarness(defaultHandler())
    const actors = createV3Actors(harness.options({ env: { PATH: process.env.PATH ?? "", OPENAI_API_KEY: API_KEY } }))
    await expectV3ActorError(actors.author(), "implicit-provider")
    expect(harness.commands).toEqual([])
  })

  it("工厂零 IO：构造时不建 runDir / authorDir / budgetDir", async () => {
    const root = await mkdtemp(join(tmpdir(), "v3-actors-zero-"))
    cleanup.push(root)
    const runDir = join(root, "run-not-created")
    const budgetDir = join(root, "budget-not-created")
    createV3Actors({
      config: makeConfig(),
      workspaceRoot: join(root, "workspace"),
      budgetDir,
      runDir,
      transport: async () => ({ code: 0, stdout: "", stderr: "" }),
      gnxPath: join(root, "gnx.mjs"),
      cwd: root,
      env: { OPENAI_BASE_URL: "https://e.invalid/v1", OPENAI_API_KEY: API_KEY },
    })
    expect(existsSync(runDir)).toBe(false)
    expect(existsSync(budgetDir)).toBe(false)
    expect(existsSync(join(runDir, V3_AUTHOR_STAGE_DIRNAME))).toBe(false)
  })
})

// ── ③ revise：快慢两环 ────────────────────────────────────────────────────

async function authorOnce(harness: Harness) {
  return createV3Actors(harness.options()).author()
}

describe("revise()", () => {
  it.each(["v3-tool", "v3-mental"] as const)("%s: arm controls sandbox access for every training subprocess", async arm => {
    const harness = await makeHarness(defaultHandler())
    const options = harness.options()
    const actors = createV3Actors({ ...options, config: { ...options.config, arm } })
    const parent = await actors.author()
    for (const path of ["fast", "slow"] as const) {
      await actors.revise({ parent, path, round: 1, trainingDirs: [join(harness.root, "evidence", "e1")], outDir: join(harness.runDir, path) })
    }
    expect(new Set(harness.commands.map(c => c.stage))).toEqual(new Set(["author-general", "author-single", "reflect", "rewrite"]))
    for (const c of harness.commands) expect(c.args.includes("--v3-sandbox")).toBe(arm === "v3-tool")
  })
  it("慢环：--tag r1 / --round 1 / 证据目录透传 / 冻结事实只来自 config，产物过 loader", async () => {
    const harness = await makeHarness(defaultHandler())
    const parent = await authorOnce(harness)
    harness.commands.length = 0
    const outDir = join(harness.runDir, "r1", "proposal")
    const artifact = await createV3Actors(harness.options()).revise({
      parent,
      path: "slow",
      round: 1,
      trainingDirs: [join(harness.root, "evidence", "e1-a"), join(harness.root, "evidence", "e1-b")],
      outDir,
    })

    expect(harness.commands.length).toBe(1)
    const [command] = harness.commands
    expect(command!.stage).toBe("rewrite")
    expect(command!.args[1]).toMatch(/run-plan-rewrite\.(ts|js)$/)
    const flags = command!.args.slice(3)
    expect(flagValue(flags, "--portfolio")).toBe(parent.portfolio)
    expect(flagValue(flags, "--out")).toBe(outDir)
    expect(flagValue(flags, "--tag")).toBe("r1")
    expect(flagValue(flags, "--round")).toBe("1")
    expect(flagValue(flags, "--side")).toBe("0")
    expect(flagValue(flags, "--turns")).toBe("9")
    expect(flagValue(flags, "--run-dir")).toBe(`${join(harness.root, "evidence", "e1-a")},${join(harness.root, "evidence", "e1-b")}`)
    expect(flagValue(flags, "--seed-pools")).toBe(join(harness.workspaceRoot, "configs", "seed-pools.json"))
    expect(flagValue(flags, "--metric-set")).toBe(join(harness.workspaceRoot, "configs", "metric-set.json"))
    expect(flagValue(flags, "--metric-ids")).toBe("hp_adv_r1,intent_cover_r1")
    expect(flagValue(flags, "--model")).toBe(MODEL_NAME) // rewrite 回退 author
    expect(flagValue(flags, "--max-tokens")).toBe(String(MODEL_MAX_TOKENS))
    expect(flags).toContain("--evolution-v3")

    expect(artifact.portfolio).toBe(join(outDir, "portfolio.r1.json"))
    const accepted = await acceptV3PortfolioArtifact({ manifestPath: artifact.portfolio, expectedGameVersion: GAME_VERSION })
    expect(accepted.artifact.behaviorId).toBe(artifact.behaviorId)
    expect(accepted.labels).toEqual(["train-1", "train-3"])
  })

  it("快环：reflect + --patch/默认 --turns 8 + 落 portfolio.r1.json", async () => {
    const harness = await makeHarness(defaultHandler())
    const parent = await authorOnce(harness)
    harness.commands.length = 0
    const outDir = join(harness.runDir, "r1", "proposal")
    const artifact = await createV3Actors(harness.options()).revise({
      parent,
      path: "fast",
      round: 1,
      trainingDirs: [join(harness.root, "evidence", "e1-a")],
      outDir,
    })
    const [command] = harness.commands
    expect(command!.stage).toBe("reflect")
    expect(command!.args[1]).toMatch(/run-plan-reflect\.(ts|js)$/)
    const flags = command!.args.slice(3)
    expect(flags).toContain("--patch")
    expect(flagValue(flags, "--turns")).toBe("8")
    expect(flagValue(flags, "--evidence")).toBe("engine-only")
    expect(flagValue(flags, "--sequence-fields")).toBe("on")
    expect(flagValue(flags, "--option-sequences")).toBe("off")
    expect(flagValue(flags, "--portfolio")).toBe(parent.portfolio)
    expect(flagValue(flags, "--round")).toBe("1")
    expect(artifact.portfolio).toBe(join(outDir, "portfolio.r1.json"))
  })

  it("--out 已存在 ⇒ stale-output（绝不读上一轮的试验区）", async () => {
    const harness = await makeHarness(defaultHandler())
    const parent = await authorOnce(harness)
    harness.commands.length = 0
    const outDir = join(harness.runDir, "r1", "proposal")
    await mkdir(outDir, { recursive: true })
    await expectV3ActorError(
      createV3Actors(harness.options()).revise({ parent, path: "slow", round: 1, trainingDirs: ["/evidence/e1"], outDir }),
      "stale-output",
    )
    expect(harness.commands).toEqual([])
  })

  it("子代掉层 ⇒ layer-mismatch（同组层上才可比）", async () => {
    const handler = defaultHandler()
    const harness = await makeHarness(async (command) => {
      if (command.stage !== "rewrite" && command.stage !== "reflect") return handler(command)
      const outDir = flagValue(command.args, "--out")!
      const tag = flagValue(command.args, "--tag") ?? `r${flagValue(command.args, "--round")}`
      await landPortfolio({
        outDir,
        tag,
        general: makePlan({ opponent: { kind: "unknown_deck" }, priority: 60 }),
        singles: [
          { label: "train-1", opponentDeckCode: OPP_DECK_A, plan: makePlan({ opponent: { kind: "known_deck", deckCode: OPP_DECK_A }, priority: 60 }) },
        ],
      })
      return
    })
    const parent = await authorOnce(harness)
    const error = await expectV3ActorError(
      createV3Actors(harness.options()).revise({
        parent,
        path: "slow",
        round: 1,
        trainingDirs: ["/evidence/e1"],
        outDir: join(harness.runDir, "r1", "proposal"),
      }),
      "layer-mismatch",
    )
    expect(error.message).toMatch(/train-3|层集合/)
  })

  it("子代层是 V1 ⇒ plan-version", async () => {
    const handler = defaultHandler()
    const harness = await makeHarness(async (command) => {
      if (command.stage !== "rewrite" && command.stage !== "reflect") return handler(command)
      const outDir = flagValue(command.args, "--out")!
      const tag = flagValue(command.args, "--tag") ?? `r${flagValue(command.args, "--round")}`
      await landPortfolio({
        outDir,
        tag,
        general: makePlan({ opponent: { kind: "unknown_deck" }, version: "GamePlanV1" }),
        singles: [],
      })
      return
    })
    const parent = await authorOnce(harness)
    await expectV3ActorError(
      createV3Actors(harness.options()).revise({
        parent,
        path: "slow",
        round: 1,
        trainingDirs: ["/evidence/e1"],
        outDir: join(harness.runDir, "r1", "proposal"),
      }),
      "plan-version",
    )
  })

  it("父代 manifest 不存在 ⇒ missing-artifact（不拿半成品当起点）", async () => {
    const harness = await makeHarness(defaultHandler())
    await expectV3ActorError(
      createV3Actors(harness.options()).revise({
        parent: { portfolio: join(harness.runDir, "author", "portfolio.r0.json"), behaviorId: "0".repeat(64) },
        path: "fast",
        round: 1,
        trainingDirs: ["/evidence/e1"],
        outDir: join(harness.runDir, "r1", "proposal"),
      }),
      "missing-artifact",
    )
    expect(harness.commands).toEqual([])
  })

  it("证据目录为空 / 轮次非法 ⇒ invalid-input（且不起子进程）", async () => {
    const harness = await makeHarness(defaultHandler())
    const parent = await authorOnce(harness)
    harness.commands.length = 0
    const actors = createV3Actors(harness.options())
    await expectV3ActorError(
      actors.revise({ parent, path: "slow", round: 1, trainingDirs: [], outDir: join(harness.runDir, "r1", "p") }),
      "invalid-input",
    )
    await expectV3ActorError(
      actors.revise({ parent, path: "fast", round: 1.5, trainingDirs: ["/e"], outDir: join(harness.runDir, "r1", "q") }),
      "invalid-input",
    )
    expect(harness.commands).toEqual([])
  })

  it("路径非法（快了）⇒ invalid-input", async () => {
    const harness = await makeHarness(defaultHandler())
    const parent = await authorOnce(harness)
    await expectV3ActorError(
      createV3Actors(harness.options()).revise({
        parent,
        path: "sideways" as V3Path,
        round: 1,
        trainingDirs: ["/evidence/e1"],
        outDir: join(harness.runDir, "r1", "proposal"),
      }),
      "invalid-input",
    )
  })
})

// ── ④ 验收面：planId 自洽 / manifest 结构 ─────────────────────────────────

describe("acceptV3PortfolioArtifact", () => {
  it("文件内 planId 与内容不一致 ⇒ planid-mismatch", async () => {
    const harness = await makeHarness(defaultHandler())
    const artifact = await authorOnce(harness)
    const manifest = JSON.parse(await readFile(artifact.portfolio, "utf-8")) as PlanPortfolioV1
    const generalPath = join(dirname(artifact.portfolio), manifest.generalPlan)
    const general = JSON.parse(await readFile(generalPath, "utf-8")) as GamePlanV1
    await writeJson(generalPath, { ...general, planId: "deadbeefcafe" })
    await expectV3ActorError(
      acceptV3PortfolioArtifact({ manifestPath: artifact.portfolio, expectedGameVersion: GAME_VERSION }),
      "planid-mismatch",
    )
  })

  it("版本未钉住（各层缺 gameVersion）⇒ invalid-artifact", async () => {
    const harness = await makeHarness(defaultHandler())
    const artifact = await authorOnce(harness)
    await expectV3ActorError(
      acceptV3PortfolioArtifact({ manifestPath: artifact.portfolio, expectedGameVersion: "v5.0.0" }),
      "invalid-artifact",
    )
  })

  it("层内容不合法（无效牌组）⇒ invalid-artifact（无效 patch 不采纳）", async () => {
    const handler = defaultHandler()
    const harness = await makeHarness(async (command) => {
      if (command.stage !== "rewrite" && command.stage !== "reflect") return handler(command)
      const outDir = flagValue(command.args, "--out")!
      const tag = flagValue(command.args, "--tag") ?? `r${flagValue(command.args, "--round")}`
      const broken = { ...makePlan({ opponent: { kind: "unknown_deck" } }), context: { gameVersion: GAME_VERSION, deckCode: "not-a-deck-code", opponent: { kind: "unknown_deck" } } }
      await writeJson(join(outDir, "plans", `general.${tag}.json`), broken)
      await writeJson(join(outDir, `portfolio.${tag}.json`), { version: "PlanPortfolioV1", generalPlan: `plans/general.${tag}.json`, singles: [] })
      return
    })
    const parent = await authorOnce(harness)
    await expectV3ActorError(
      createV3Actors(harness.options()).revise({
        parent,
        path: "fast",
        round: 1,
        trainingDirs: ["/evidence/e1"],
        outDir: join(harness.runDir, "r1", "proposal"),
      }),
      "invalid-artifact",
    )
  })

  it("产物名与生产落盘器同源：--round N ⇒ portfolio.rN.json", async () => {
    const harness = await makeHarness(defaultHandler())
    const parent = await authorOnce(harness)
    const outDir = join(harness.runDir, "r3", "proposal")
    const artifact = await createV3Actors(harness.options()).revise({
      parent,
      path: "slow",
      round: 3,
      trainingDirs: ["/evidence/e3"],
      outDir,
    })
    // 生产侧 `portfolioTagOf({ round })` 给出 r3，`writePortfolioManifest` 写 portfolio.r3.json
    const manifest = JSON.parse(await readFile(parent.portfolio, "utf-8")) as PlanPortfolioV1
    expect(v3GenerationManifestPath(outDir, portfolioTagOf({ round: 3, portfolioPath: parent.portfolio }, manifest))).toBe(join(outDir, "portfolio.r3.json"))
    expect(artifact.portfolio).toBe(join(outDir, "portfolio.r3.json"))
    expect(existsSync(artifact.portfolio)).toBe(true)
  })
})

// ── ⑤ 缺省运行期布局：真 gnx / 真 CLI 入口（不注入路径时的生产默认）────────────

describe("缺省运行期布局", () => {
  it("不注入 gnxPath/cwd 时，spawn 目标指向仓库里真实存在的 gnx 与 CLI 入口", async () => {
    const harness = await makeHarness(defaultHandler())
    const options = harness.options()
    // 去掉注入项：走 packageRootOf / cliPathOf 的缺省解析
    delete (options as { gnxPath?: string }).gnxPath
    delete (options as { cwd?: string }).cwd
    await createV3Actors(options).author()
    const [command] = harness.commands
    expect(existsSync(command!.args[0]!)).toBe(true) // packages/config/bin/gnx.mjs
    expect(command!.args[0]!.replace(/\\/g, "/")).toMatch(/\/packages\/config\/bin\/gnx\.mjs$/)
    expect(existsSync(command!.args[1]!)).toBe(true) // src/runtime/plan-oneshot/cli/run-plan-author.ts
    expect(command!.cwd.replace(/\\/g, "/")).toMatch(/\/packages\/gi-agent$/)
  })
})

describe("v3-actors：策略消融参数映射与 independent 模式验收", () => {
  it("v3AuthorCliArgs / revise args 按策略档案追加正确旗标；Arm D Single 省略 --general-plan", () => {
    const baseAuthor = {
      deckCode: "DECK0",
      gameVersion: GAME_VERSION,
      model: { role: "author" as const, model: "deepseek-flash", maxTokens: 65536 },
      outPath: "/tmp/out.json",
    }
    expect(v3AuthorCliArgs(baseAuthor)).not.toContain("--v3-prompt-fix")
    const armC = v3AuthorCliArgs({ ...baseAuthor, generalPlanPath: "/tmp/gen.json", opponentDeckCode: "OPP", v3PromptFix: true, v3DefaultOpener: true })
    expect(armC).toContain("--general-plan")
    expect(armC).toContain("--v3-prompt-fix")
    expect(armC).toContain("--v3-default-opener")

    const armD = v3AuthorCliArgs({ ...baseAuthor, opponentDeckCode: "OPP", v3PromptFix: true, independentSingle: true })
    expect(armD).not.toContain("--general-plan")
    expect(armD).toContain("--opponent-deck")
    expect(armD).toContain("--v3-independent-single")
    expect(armD).toContain("--v3-prompt-fix")
    expect(() => v3AuthorCliArgs({ ...baseAuthor, generalPlanPath: "/tmp/gen.json", opponentDeckCode: "OPP", independentSingle: true })).toThrow(/generalPlanPath/)

    const slowC = v3SlowReviseCliArgs({
      parentManifestPath: "/tmp/p.json",
      outDir: "/tmp/out",
      tag: "r1",
      round: 1,
      runDirs: ["/tmp/e1"],
      seedPoolsPath: "/tmp/pools.json",
      metricSetPath: "/tmp/metrics.json",
      metricIds: ["m1"],
      model: { role: "rewrite" as const, model: "deepseek-flash", maxTokens: 65536 },
      v3PromptFix: true,
      v3DefaultOpener: true,
    })
    expect(slowC).toContain("--v3-prompt-fix")
    expect(slowC).toContain("--v3-default-opener")
    const fastB = v3FastReviseCliArgs({
      parentManifestPath: "/tmp/p.json",
      outDir: "/tmp/out",
      tag: "r1",
      round: 1,
      runDirs: ["/tmp/e1"],
      seedPoolsPath: "/tmp/pools.json",
      metricSetPath: "/tmp/metrics.json",
      metricIds: ["m1"],
      model: { role: "reflect" as const, model: "deepseek-flash", maxTokens: 65536 },
      v3PromptFix: true,
    })
    expect(fastB).toContain("--v3-prompt-fix")
    expect(fastB).not.toContain("--v3-default-opener")
  })

  it("v3PortfolioLayersOf 区分 independent 路由；acceptV3PortfolioArtifact 核验 expectedModes", async () => {
    const plan = makePlan({ opponent: { kind: "known_deck", deckCode: "D2" } })
    const layers = v3PortfolioLayersOf({
      manifest: { version: "PlanPortfolioV1", generalPlan: "g.json", singles: [] },
      general: plan,
      generalId: plan.planId,
      singles: [{ label: "ind", opponentDeckCode: "D2", planRef: "s.json", plan, planId: plan.planId, mode: "independent" }],
      portfolioId: "pf0000000001",
    })
    expect(layers.map((l) => l.route)).toEqual(["general", "single:ind:independent"])

    const harness = await makeHarness(defaultHandler())
    const authored = await authorOnce(harness)
    const firstLabel = (JSON.parse(await readFile(authored.portfolio, "utf-8")) as PlanPortfolioV1).singles[0]!.label!
    await expectV3ActorError(
      acceptV3PortfolioArtifact({
        manifestPath: authored.portfolio,
        expectedGameVersion: GAME_VERSION,
        expectedModes: { [firstLabel]: "independent" },
      }),
      "layer-mismatch",
    )
  })

  it("applyGeneralFallback 将负收益 independent 单层迁至 generalRoutes 并通过 expectedModes 校验", async () => {
    const fallbackHandler = defaultHandler()
    const harness = await makeHarness(async (command) => {
      if (command.stage === "author-single" && command.args.includes("--v3-independent-single")) {
        const out = flagValue(command.args, "--out")!
        const opponentDeckCode = flagValue(command.args, "--opponent-deck")!
        const refused = await reserveLikeCli(out, "file")
        if (refused !== null) return refused
        const base = makePlan({ opponent: { kind: "known_deck", deckCode: opponentDeckCode } }) as unknown as Record<string, unknown>
        const withOpener = {
          ...base,
          opening: { chooseActive: [{ characterDefId: 2201, reason: "independent opener" }], mulligan: [], reroll: [] },
        }
        await writeJson(out, { ...withOpener, planId: computePlanId(withOpener as unknown as PlanIdInput) })
        return
      }
      return fallbackHandler(command)
    })
    const opts = harness.options({
      config: makeConfig({ strategyConfig: { profile: "v3_independent_single_fallback", recordGeneralControl: true } }),
    })
    const actors = createV3Actors(opts)
    const authored = await actors.author()
    const rawAuthored = JSON.parse(await readFile(authored.portfolio, "utf-8")) as PlanPortfolioV1
    expect(rawAuthored.singles.map((s) => s.mode)).toEqual(["independent", "independent"])

    const firstLabel = rawAuthored.singles[0]!.label!
    const secondLabel = rawAuthored.singles[1]!.label!
    const fbDir = join(harness.runDir, "r0", "fallback")
    const fallbacked = await actors.applyGeneralFallback!({
      artifact: authored,
      fallbackLabels: [firstLabel],
      outDir: fbDir,
    })

    const fbManifest = JSON.parse(await readFile(fallbacked.portfolio, "utf-8")) as PlanPortfolioV1
    expect(fbManifest.singles).toEqual([
      expect.objectContaining({ label: secondLabel, mode: "independent" }),
      expect.objectContaining({ label: firstLabel, mode: "general" }),
    ])
    expect(fbManifest.singles.find((s) => s.label === firstLabel)?.planRef).toBeUndefined()

    const rechecked = await acceptV3PortfolioArtifact({
      manifestPath: fallbacked.portfolio,
      expectedGameVersion: GAME_VERSION,
      expectedLabels: [firstLabel, secondLabel],
      expectedModes: { [firstLabel]: "general", [secondLabel]: "independent" },
    })
    expect(rechecked.artifact).toEqual(fallbacked)
    expect(rechecked.modes).toEqual({ [firstLabel]: "general", [secondLabel]: "independent" })
  })

  it("inspectPortfolioDiff 识别逐层变化，assemblePortfolio 按赢家列表拼出局部采纳组合", async () => {
    const inner = defaultHandler()
    const makeIndPlan = (opp: string, prio: number) => {
      const base = makePlan({ opponent: { kind: "known_deck", deckCode: opp }, priority: prio }) as unknown as Record<string, unknown>
      const withOpener = {
        ...base,
        opening: { chooseActive: [{ characterDefId: 2201, reason: "independent opener" }], mulligan: [], reroll: [] },
      }
      return { ...withOpener, planId: computePlanId(withOpener as unknown as PlanIdInput) } as unknown as GamePlanV1
    }
    const harness = await makeHarness(async (command) => {
      if (command.stage === "author-single" && command.args.includes("--v3-independent-single")) {
        const out = flagValue(command.args, "--out")!
        const opp = flagValue(command.args, "--opponent-deck")!
        const refused = await reserveLikeCli(out, "file")
        if (refused !== null) return refused
        await writeJson(out, makeIndPlan(opp, 50))
        return
      }
      if (command.stage === "reflect") {
        const outDir = flagValue(command.args, "--out")!
        const refused = await reserveLikeCli(outDir, "directory")
        if (refused !== null) return refused
        const tag = flagValue(command.args, "--tag") ?? `r${flagValue(command.args, "--round")}`
        const parentMf = JSON.parse(await readFile(flagValue(command.args, "--portfolio")!, "utf-8")) as PlanPortfolioV1
        const childGen = makePlan({ opponent: { kind: "unknown_deck" }, priority: 50 }) // 同父 General 未改
        const s0 = parentMf.singles[0]!
        const s1 = parentMf.singles[1]!
        const genRef = `plans/general.${tag}.json`
        const s0Ref = `plans/single.${s0.label}.${tag}.json`
        const s1Ref = `plans/single.${s1.label}.${tag}.json`
        await writeJson(join(outDir, genRef), childGen)
        await writeJson(join(outDir, s0Ref), makeIndPlan(s0.opponentDeckCode, 40))
        await writeJson(join(outDir, s1Ref), makeIndPlan(s1.opponentDeckCode, 60))
        const childMf: PlanPortfolioV1 = {
          version: "PlanPortfolioV1",
          generalPlan: genRef,
          singles: [
            { label: s0.label, opponentDeckCode: s0.opponentDeckCode, mode: "independent", planRef: s0Ref },
            { label: s1.label, opponentDeckCode: s1.opponentDeckCode, mode: "independent", planRef: s1Ref },
          ],
          lineage: { generalId: childGen.planId },
        }
        await writeJson(join(outDir, `portfolio.${tag}.json`), childMf)
        return
      }
      return inner(command)
    })

    const actors = createV3Actors(harness.options({
      config: makeConfig({ strategyConfig: { profile: "v3_independent_single_per_opponent_gate", recordGeneralControl: true } }),
    }))
    const parent = await actors.author()
    const child = await actors.revise({ parent, path: "fast", round: 1, trainingDirs: ["/tmp/e1"], outDir: join(harness.runDir, "r1", "proposal") })

    const diff = await actors.inspectPortfolioDiff!(parent, child)
    expect(diff.generalChanged).toBe(false)
    expect(diff.independentSingles.map((s) => s.changed)).toEqual([true, true])

    const winnerLabel = diff.independentSingles[0]!.label
    const loserLabel = diff.independentSingles[1]!.label
    const assembled = await actors.assemblePortfolio!({
      parent,
      child,
      adoptGeneral: false,
      adoptSingles: [winnerLabel],
      round: 1,
      outDir: join(harness.runDir, "r1", "adopted"),
    })
    const parentAcc = await acceptV3PortfolioArtifact({ manifestPath: parent.portfolio, expectedGameVersion: GAME_VERSION })
    const childAcc = await acceptV3PortfolioArtifact({ manifestPath: child.portfolio, expectedGameVersion: GAME_VERSION })
    const asmAcc = await acceptV3PortfolioArtifact({ manifestPath: assembled.portfolio, expectedGameVersion: GAME_VERSION })
    expect(asmAcc.generalId).toBe(parentAcc.generalId)
    expect(asmAcc.planIds[winnerLabel]).toBe(childAcc.planIds[winnerLabel])
    expect(asmAcc.planIds[loserLabel]).toBe(parentAcc.planIds[loserLabel])
  })

  it("D4 promoteSingle 支持将 overlay/general 路由单项升级为 independent，且 assemblePortfolio 支持混编回退/采纳", async () => {
    const inner = defaultHandler()
    const makeIndPlan = (opp: string, prio: number) => {
      const base = makePlan({ opponent: { kind: "known_deck", deckCode: opp }, priority: prio }) as unknown as Record<string, unknown>
      const withOpener = {
        ...base,
        opening: { chooseActive: [{ characterDefId: 2201, reason: "independent opener" }], mulligan: [], reroll: [] },
      }
      return { ...withOpener, planId: computePlanId(withOpener as unknown as PlanIdInput) } as unknown as GamePlanV1
    }
    const seenRewriteFlags: string[][] = []
    const harness = await makeHarness(async (command) => {
      if (command.stage === "rewrite") {
        seenRewriteFlags.push([...command.args])
        const outDir = flagValue(command.args, "--out")!
        const refused = await reserveLikeCli(outDir, "directory")
        if (refused !== null) return refused
        const targetLabel = flagValue(command.args, "--promote-independent")!
        const tag = flagValue(command.args, "--tag") ?? `r${flagValue(command.args, "--round")}`
        const parentMf = JSON.parse(await readFile(flagValue(command.args, "--portfolio")!, "utf-8")) as PlanPortfolioV1
        const parentGen = JSON.parse(await readFile(join(dirname(flagValue(command.args, "--portfolio")!), parentMf.generalPlan), "utf-8")) as GamePlanV1
        const genRef = `plans/general.${tag}.json`
        await writeJson(join(outDir, genRef), parentGen)
        const nextSingles: PlanPortfolioV1["singles"] = []
        for (const s of parentMf.singles) {
          const sRef = `plans/single.${s.label}.${tag}.json`
          if (s.label === targetLabel) {
            await writeJson(join(outDir, sRef), makeIndPlan(s.opponentDeckCode, 77))
            nextSingles.push({ label: s.label, opponentDeckCode: s.opponentDeckCode, mode: "independent", planRef: sRef })
          } else if (s.mode === "general") {
            nextSingles.push({ label: s.label, opponentDeckCode: s.opponentDeckCode, mode: "general" })
          } else {
            const sPlan = JSON.parse(await readFile(join(dirname(flagValue(command.args, "--portfolio")!), s.planRef!), "utf-8")) as GamePlanV1
            await writeJson(join(outDir, sRef), sPlan)
            nextSingles.push({ label: s.label, opponentDeckCode: s.opponentDeckCode, ...(s.mode ? { mode: s.mode } : {}), planRef: sRef })
          }
        }
        await writeJson(join(outDir, `portfolio.${tag}.json`), {
          version: "PlanPortfolioV1",
          generalPlan: genRef,
          singles: nextSingles,
          lineage: { generalId: parentGen.planId },
        })
        return
      }
      return inner(command)
    })

    const actors = createV3Actors(harness.options({
      config: makeConfig({ rounds: 5, strategyConfig: { profile: "v3_staged_independent_single", recordGeneralControl: true } }),
    }))
    const parent0 = await actors.author()
    const rawParent0 = JSON.parse(await readFile(parent0.portfolio, "utf-8")) as PlanPortfolioV1
    expect(rawParent0.singles.every((s) => s.mode === undefined || s.mode === "overlay")).toBe(true)

    const fallbacked = await actors.applyGeneralFallback!({
      artifact: parent0,
      fallbackLabels: [rawParent0.singles[1]!.label!],
      outDir: join(harness.runDir, "r0", "fallback"),
    })
    expect(await actors.nonIndependentLabels!(fallbacked)).toEqual(
      rawParent0.singles.map((s) => s.label!).sort(),
    )

    const target = rawParent0.singles[1]!.label!
    const other = rawParent0.singles[0]!.label!
    const promoted = await actors.promoteSingle!({
      parent: fallbacked,
      targetLabel: target,
      round: 3,
      trainingDirs: ["/tmp/e3"],
      outDir: join(harness.runDir, "r3", "proposal"),
    })
    expect(seenRewriteFlags[0]).toContain("--promote-independent")
    expect(seenRewriteFlags[0]).toContain(target)
    expect(await actors.nonIndependentLabels!(promoted)).toEqual([other])

    const diff = await actors.inspectPortfolioDiff!(fallbacked, promoted)
    expect(diff.generalChanged).toBe(false)
    expect(diff.generalRouteLabels).toEqual([other])
    expect(diff.independentSingles).toEqual([
      expect.objectContaining({ label: target, changed: true }),
    ])

    const rejectedAsm = await actors.assemblePortfolio!({
      parent: fallbacked,
      child: promoted,
      adoptGeneral: false,
      adoptSingles: [],
      round: 3,
      outDir: join(harness.runDir, "r3", "adopted-reject"),
    })
    const rejAcc = await acceptV3PortfolioArtifact({ manifestPath: rejectedAsm.portfolio, expectedGameVersion: GAME_VERSION })
    expect(rejAcc.modes).toEqual({ [target]: "general", [other]: "overlay" })

    const adoptedAsm = await actors.assemblePortfolio!({
      parent: fallbacked,
      child: promoted,
      adoptGeneral: false,
      adoptSingles: [target],
      round: 3,
      outDir: join(harness.runDir, "r3", "adopted-win"),
    })
    const adAcc = await acceptV3PortfolioArtifact({ manifestPath: adoptedAsm.portfolio, expectedGameVersion: GAME_VERSION })
    expect(adAcc.modes).toEqual({ [target]: "independent", [other]: "overlay" })
  })
})
