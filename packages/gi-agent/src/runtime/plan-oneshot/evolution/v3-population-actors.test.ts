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
 * `v3-population-actors` 的黑盒契约测试：**不真起 CLI、不联网、不付费**。
 *
 * 命令传输换成 mock（逐条记录真实 argv，并就地写出草稿），因此这里钉的是生产行为：
 * 1. `authorGeneral` 真的落一棵**可装载**的 General-only portfolio，并把机制排除表交给 CLI；
 * 2. `mutate` 真的复用 `plan:reflect --patch` 的 General-only 形态，且**机制没变就拒**、
 *    **缺 2–4 句 mutationSummary 就拒**；
 * 3. `refreshSingles` 真的按对手牌组并行刷新，产出 general + 全部 singles 的可装载树；
 * 4. 产物目录已存在 / 父代不是 General-only / 模型自述与实际结构脱钩 ⇒ 一律拒。
 */

import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { BudgetLedger, V3_BUDGET_DIR_ENV } from "./v3-budget.js"
import {
  countSentences,
  createV3PopulationActors,
  v3MutationSummaryIssues,
  v3PopulationMechanismOf,
  V3_POPULATION_AUTHOR_NOTE,
  V3_POPULATION_MUTATION_NOTE,
  V3_POPULATION_SINGLES_NOTE,
  V3_HARNESS_TURN_CAP_REASONS,
  type CreateV3PopulationActorsOptions,
  type V3PopArtifact,
} from "./v3-population-actors.js"
import { V3ActorError, type V3Command, type V3CommandResult, type V3CommandTransport } from "./v3-actors.js"
import { measureWordsOf } from "./v3-population-history.js"
import { behaviorIdOf } from "./v4-behavior-id.js"
import { V4_EXPRESSION_FIXTURE, withExpressionFields } from "./v4-population-test-fixture.js"
import { v3BehaviorId } from "./v3-cycle.js"
import { classifyV3PopError, isV3PopRecoverable } from "./v3-population-errors.js"
import type { V3ConfigV1 } from "./v3-config.js"
import type { GamePlanV1 } from "../game-plan-v1.js"
import { computePlanId, type PlanIdInput } from "../validate.js"
import { loadPortfolioWithValidation } from "../portfolio.js"

// ── 固定事实 ──────────────────────────────────────────────────────────────

const OWN_DECK = "BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB"
const OPP_DECK_A = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"
const OPP_DECK_B = "AnDgyQkMApCw24gOCJCA6Z0OCaDQ6rMOC9Aw9rgPC9CA/rsQCyGwC7wQC7HAD8cQDPAA"
const GAME_VERSION = "v6.6.0"
const MODEL_NAME = "fixture-model-20260101"

function makeConfig(): V3ConfigV1 {
  return {
    schema: "plan-evolution-v3/1",
    runId: "run-v3-pop-test",
    deckCode: OWN_DECK,
    gameVersion: GAME_VERSION,
    seedPoolsPath: "seed-pools/1.json",
    metrics: { setPath: "plan-metric-set/1.json", metricIds: ["m-a", "m-b"] },
    models: {
      author: { provider: "fixture", model: MODEL_NAME, maxTokens: 4096 },
      rewrite: { provider: "fixture", model: MODEL_NAME, maxTokens: 4096 },
      reflect: { provider: "fixture", model: MODEL_NAME, maxTokens: 4096 },
    },
    publicOpponents: [
      { id: "ref-a", deckCode: OPP_DECK_A },
      { id: "ref-b", deckCode: OPP_DECK_B },
    ],
    evolutionOpponents: [
      {
        id: "train",
        opponents: [
          { id: "a", deckCode: OPP_DECK_A },
          { id: "b", deckCode: OPP_DECK_B },
        ],
      },
    ],
  } as unknown as V3ConfigV1
}

/** 合法 GamePlanV2 最小形态（结构与内容可切换，用来造"机制变了/没变"） */
function makePlan(input: {
  opponent: { kind: "unknown_deck" } | { kind: "known_deck"; deckCode: string }
  intentId?: string
  actionCase?: string
  priority?: number
}): GamePlanV1 {
  const base = {
    version: "GamePlanV2" as const,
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
    intents: [
      {
        id: input.intentId ?? "setup",
        entry_priority: 100,
        entry_when: [],
        rules: [
          {
            priority: 5,
            when: [],
            then: { action_case: input.actionCase ?? "useSkill" },
            reason: "fixture 意图规则",
          },
        ],
      },
    ],
    fallback: { policy: "conservative" },
  }
  return { ...base, planId: computePlanId(base as unknown as PlanIdInput) } as unknown as GamePlanV1
}

/**
 * 合规的公共设计说明（200–300 计量词，口径 = `measureWordsOf`）。
 * 用真实英文句子拼到区间内，避免手写数词数漂移。
 */
function makePublicSummary(): string {
  const sentence = "This arm keeps a single general plan that opens on the ramp character and reserves the burst window for the second round, because the public opponent matrix shows the defensive pivot only becomes affordable after the first energy refresh. "
  let text = ""
  while (measureWordsOf(text) < 250) text += sentence
  return text.trim()
}

/** 合规的 mutationSummary（2–4 句） */
function makeMutationSummary(): string {
  return "The mutation moved the reserve budget from the ramp intent to the burst intent. It also raised the defensive threshold so the pivot fires one beat earlier than the parent."
}

// ── 测试台 ────────────────────────────────────────────────────────────────

interface Harness {
  readonly root: string
  readonly commands: V3Command[]
  options(overrides?: Partial<CreateV3PopulationActorsOptions>): CreateV3PopulationActorsOptions
}

function flagOf(args: readonly string[], flag: string): string | undefined {
  const index = args.indexOf(flag)
  return index >= 0 && index + 1 < args.length ? args[index + 1] : undefined
}

describe("V3 种群演员（General-only）", () => {
  let roots: string[] = []

  beforeEach(() => {
    roots = []
  })

  afterEach(async () => {
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
  })

  async function harness(handlers: {
    author?: (command: V3Command) => Promise<void>
    reflect?: (command: V3Command) => Promise<void>
  } = {}): Promise<Harness> {
    const root = await mkdtemp(join(tmpdir(), "v3-pop-"))
    roots.push(root)
    const workspaceRoot = join(root, "ws")
    const budgetDir = join(root, "budget")
    await mkdir(workspaceRoot, { recursive: true })
    await mkdir(join(workspaceRoot, "seed-pools"), { recursive: true })
    await mkdir(join(workspaceRoot, "plan-metric-set"), { recursive: true })
    await writeFile(join(workspaceRoot, "seed-pools", "1.json"), "{}\n", "utf-8")
    await writeFile(join(workspaceRoot, "plan-metric-set", "1.json"), "{}\n", "utf-8")
    await BudgetLedger.init({ dir: budgetDir, maxCalls: 64, maxTokens: 1_000_000 })
    const commands: V3Command[] = []
    const transport: V3CommandTransport = async (command) => {
      commands.push(command)
      const isAuthor = command.args.some((arg: string) => arg.includes("run-plan-author"))
      const handler = isAuthor ? handlers.author : handlers.reflect
      if (handler !== undefined) await handler(command)
      const result: V3CommandResult = { code: 0, stdout: "", stderr: "", timedOut: false }
      return result
    }
    return {
      root,
      commands,
      options: (overrides = {}) => ({
        config: makeConfig(),
        workspaceRoot,
        budgetDir,
        runDir: join(root, "run"),
        transport,
        cwd: root,
        gnxPath: join(root, "gnx.mjs"),
        providers: {
          fixture: { baseUrl: "https://fixture.invalid/v1", apiKeyEnv: "FIXTURE_API_KEY" },
        },
        env: { ...process.env, [V3_BUDGET_DIR_ENV]: budgetDir, FIXTURE_API_KEY: "sk-fixture-0123456789abcdef" },
        ...overrides,
      }),
    }
  }

  /** 把草稿写到 argv 里的 `--out` */
  async function writeDraft(command: V3Command, plan: GamePlanV1): Promise<void> {
    const out = flagOf(command.args, "--out")
    if (out === undefined) throw new Error("mock：argv 里没有 --out")
    await mkdir(join(out, ".."), { recursive: true })
    await writeFile(out, `${JSON.stringify(plan, null, 2)}\n`, "utf-8")
  }

  // ── 结构指纹 ──────────────────────────────────────────────────────────

  it("机制指纹：结构变则变，散文（reason）变则不变", () => {
    const base = makePlan({ opponent: { kind: "unknown_deck" } })
    const baseRules = base.rules as unknown as Record<string, unknown>[]
    const sameStructureOtherProse = {
      ...base,
      rules: [{ ...baseRules[0], reason: "换了一段完全不同的说明文字" }],
    }
    expect(v3PopulationMechanismOf(sameStructureOtherProse)).toBe(v3PopulationMechanismOf(base))

    // 重命名意图是同构：id 不进指纹（旧口径会把它当新机制，已修正）
    const renamedIntent = makePlan({ opponent: { kind: "unknown_deck" }, intentId: "burst" })
    expect(v3PopulationMechanismOf(renamedIntent)).toBe(v3PopulationMechanismOf(base))

    // 真的改首发（结构变了）⇒ 必须区分
    const otherOpener = { ...base, opening: { chooseActive: [{ characterDefId: 1107, reason: "x" }], mulligan: [], reroll: [] } }
    expect(v3PopulationMechanismOf(otherOpener)).not.toBe(v3PopulationMechanismOf(base))

    // 拓扑（mechanismSummaryOf 口径）**含动作集**、**不含**阈值/预算/散文：
    // 换 rule-action 是结构变化；只调阈值属于快环精修（见 selection 的 focused tests）。
    const otherAction = makePlan({ opponent: { kind: "unknown_deck" }, actionCase: "playCard" })
    expect(v3PopulationMechanismOf(otherAction)).not.toBe(v3PopulationMechanismOf(base))
    expect(v3BehaviorId([{ route: "general", plan: otherAction as object }]))
      .not.toBe(v3BehaviorId([{ route: "general", plan: base as object }]))
  })

  it("mutationSummary：句数 2–4，太短/单句/过长都拒", () => {
    expect(countSentences("One. Two.")).toBe(2)
    expect(v3MutationSummaryIssues("We moved the ramp axis from setup to burst. The defensive pivot now triggers earlier.")).toEqual([])
    expect(v3MutationSummaryIssues("只改了一句。").length).toBeGreaterThan(0)
    expect(v3MutationSummaryIssues("a. b. c. d. e.").length).toBeGreaterThan(0)
    expect(v3MutationSummaryIssues(undefined).length).toBeGreaterThan(0)
  })

  // ── authorGeneral ─────────────────────────────────────────────────────

  it.each(["v3-me-tool", "v3-me-mental"] as const)("%s authorGeneral：按实验臂传沙盒权限，保存 General-only portfolio", async arm => {
    const plan = makePlan({ opponent: { kind: "unknown_deck" } })
    const bench = await harness({
      author: async (command) => {
        await writeDraft(command, plan)
        const out = flagOf(command.args, "--out")!
        await writeFile(
          join(out, "..", "..", "..", V3_POPULATION_AUTHOR_NOTE),
          `${JSON.stringify({ summary: makePublicSummary() })}
`,
          "utf-8",
        )
      },
    })
    const outDir = join(bench.root, "gen0-ind0")
    const options = bench.options()
    const actors = createV3PopulationActors({ ...options, config: { ...options.config, arm } })
    const artifact = await actors.authorGeneral({
      generation: 0,
      index: 0,
      previousMechanisms: [],
      outDir,
    })

    const command = bench.commands[0]!
    expect(command.args.some((arg: string) => arg.includes("run-plan-author"))).toBe(true)
    expect(command.args).toContain("--unknown")
    expect(command.args).toContain("--evolution-v3")
    expect(command.args.includes("--v3-sandbox")).toBe(arm === "v3-me-tool")
    // 排除表以**文件**形式传入（argv 里只有路径）
    const excludePath = flagOf(command.args, "--population-exclude")
    expect(excludePath).toBeDefined()
    const exclude = JSON.parse(await readFile(excludePath!, "utf-8")) as { mechanisms: string[] }
    expect(exclude.mechanisms).toEqual([])

    // 产物：真实可装载，且只有 General
    const loaded = await loadPortfolioWithValidation(artifact.portfolio)
    expect(loaded.portfolio.singles).toHaveLength(0)
    expect(loaded.portfolio.general.planId).toBe(plan.planId)
    expect(artifact.mechanism).toBe(v3PopulationMechanismOf(loaded.portfolio.general))
    expect(artifact.dir).toBe(outDir)
    expect(artifact.behaviorId.length).toBeGreaterThan(0)
  })

  it("authorGeneral：结构与排除表重复 ⇒ 拒（种群退化不放过）", async () => {
    const plan = makePlan({ opponent: { kind: "unknown_deck" } })
    const bench = await harness({
      author: async (command) => {
        await writeDraft(command, plan)
        const out = flagOf(command.args, "--out")!
        await writeFile(
          join(out, "..", "..", "..", V3_POPULATION_AUTHOR_NOTE),
          `${JSON.stringify({ summary: makePublicSummary() })}
`,
          "utf-8",
        )
      },
    })
    const actors = createV3PopulationActors(bench.options())
    const mechanism = v3PopulationMechanismOf(plan)
    // 判定对象是**本次新产**的草稿（拓扑与排除表撞车）⇒ 明确的内容拒绝，可重试；
    // 共享分类器必须给出 recoverable（调度层据此重试一次）。
    const dupError = await actors.authorGeneral({ generation: 0, index: 1, previousMechanisms: [mechanism], outDir: join(bench.root, "dup") })
      .then(() => null, (caught: unknown) => caught)
    const dupActorError = dupError as V3ActorError
    expect(dupActorError.code).toBe("candidate-rejected")
    expect(isV3PopRecoverable(dupActorError)).toBe(true)
    expect(classifyV3PopError(dupActorError).basis).toBe("actor")
  })

  it("authorGeneral：outDir 已存在 ⇒ 拒，且不起子进程", async () => {
    const bench = await harness({ author: async () => {} })
    const outDir = join(bench.root, "already")
    await mkdir(outDir, { recursive: true })
    const actors = createV3PopulationActors(bench.options())
    await expect(actors.authorGeneral({ generation: 0, index: 0, previousMechanisms: [], outDir })).rejects.toMatchObject({
      code: "stale-output",
    })
    expect(bench.commands).toHaveLength(0)
  })

  it("authorGeneral：模型自述旁档（summary）被采纳；非 V2 草稿被拒", async () => {
    const plan = makePlan({ opponent: { kind: "unknown_deck" } })
    const bench = await harness({
      author: async (command) => {
        await writeDraft(command, plan)
        const out = flagOf(command.args, "--out")!
        await writeFile(
          join(out, "..", "..", "..", V3_POPULATION_AUTHOR_NOTE),
          `${JSON.stringify({ mechanism: "declared", summary: makePublicSummary() })}\n`,
          "utf-8",
        )
      },
    })
    const actors = createV3PopulationActors(bench.options())
    const artifact = await actors.authorGeneral({ generation: 0, index: 0, previousMechanisms: [], outDir: join(bench.root, "with-note") })
    expect(measureWordsOf(artifact.thoughtSummary)).toBeGreaterThanOrEqual(200)
    expect(artifact.plan.planId).toBe(plan.planId)

    const bad = await harness({ author: (command) => writeDraft(command, { ...plan, version: "GamePlanV1" } as never) })
    const badActors = createV3PopulationActors(bad.options())
    // 本次新产草稿的层检查失败 ⇒ 统一编码为 `candidate-rejected`（唯一可重试面）；
    // 具体原因（非 V2）留在 message 里。
    await expect(
      badActors.authorGeneral({ generation: 0, index: 0, previousMechanisms: [], outDir: join(bad.root, "v1") }),
    ).rejects.toMatchObject({ code: "candidate-rejected" })
  })

  it("V4 author and mutation retain stages and change identity for a hand-policy-only edit", async () => {
    const base = makePlan({ opponent: { kind: "unknown_deck" } })
    let general = withExpressionFields(base)
    const bench = await harness({
      author: async cmd => {
        await writeDraft(cmd, general as unknown as GamePlanV1)
        await writeFile(flagOf(cmd.args, "--population-author-note")!, JSON.stringify({ summary: makePublicSummary() }))
      },
      reflect: async cmd => {
        const out = flagOf(cmd.args, "--out")!
        await mkdir(join(out, "plans"), { recursive: true })
        await writeFile(join(out, "plans/general.json"), JSON.stringify(general))
        await writeFile(join(out, "portfolio.r1.json"), JSON.stringify({ version: "PlanPortfolioV1", generalPlan: "plans/general.json", singles: [] }))
        await writeFile(join(out, V3_POPULATION_MUTATION_NOTE), JSON.stringify({ summary: makePublicSummary(), mutationSummary: makeMutationSummary() }))
      },
    })
    const config = { ...bench.options().config, arm: "v4-me-mental" as const, runConfig: V4_EXPRESSION_FIXTURE }
    const actors = createV3PopulationActors(bench.options({ config }))
    const author = (dir: string) => ({ generation: 0, index: 0, previousMechanisms: [], outDir: join(bench.root, dir) })
    const parent = await actors.authorGeneral(author("v4-parent"))
    const mutation = (dir: string) => ({ generation: 1, neRound: 1, parent, trainingDirs: [join(bench.root, "ev1")], outDir: join(bench.root, dir) })
    await expect(actors.mutate({ ...mutation("wrong-id"), parent: { ...parent, behaviorId: "other-arm" } })).rejects.toMatchObject({ code: "invalid-artifact" })
    expect(bench.commands).toHaveLength(1)
    // 即使显式配置没有声明 reflexRules，真实变更也不能按父代去重。
    general = { ...general, reflexRules: [{ priority: 10, when: [{ field: "round", op: ">=", value: 3 }], then: { action_case: "declareEnd" }, reason: "收尾" }] }
    general.planId = computePlanId(general as unknown as PlanIdInput)
    const reflexChild = await actors.mutate(mutation("reflex-child"))
    expect(reflexChild.behaviorId).not.toBe(parent.behaviorId)
    expect(reflexChild.behaviorId).toBe(behaviorIdOf([{ route: "general", plan: general }], config.runConfig))
    general = withExpressionFields(base, 4)
    const child = await actors.mutate(mutation("v4-child"))
    expect(child.plan).toMatchObject({ opening: general.opening, handPolicy: general.handPolicy, intents: general.intents, onDefeatChooseActive: general.onDefeatChooseActive })
    expect(child.behaviorId).toBe(behaviorIdOf([{ route: "general", plan: child.plan }], config.runConfig))
    expect(child.behaviorId).not.toBe(parent.behaviorId)
    expect(bench.commands.every(cmd => cmd.args.includes("--evolution-v4") && !cmd.args.includes("--v3-sandbox"))).toBe(true)
    const refresher = createV3PopulationActors(bench.options({ config, transport: async cmd => {
      expect(cmd.args).toContain("--evolution-v4")
      const deckCode = flagOf(cmd.args, "--opponent-deck")!
      // Single-specific tactics are allowed but the General-only full-cycle gate must not run.
      await writeDraft(cmd, { ...makePlan({ opponent: { kind: "known_deck", deckCode } }), handPolicy: general.handPolicy })
      return { code: 0, stdout: "", stderr: "", timedOut: false }
    } }))
    const published = await refresher.refreshSingles({ generation: 1, general: child, outDir: join(bench.root, "pub-v4") })
    const pf = (await loadPortfolioWithValidation(published.portfolio)).portfolio
    expect(pf.singles).toHaveLength(2)
    expect(published.behaviorId).toBe(behaviorIdOf([{ route: "general", plan: pf.general }, ...pf.singles.map(s => ({ route: `single:${s.label}`, plan: s.plan }))], config.runConfig))
    expect(published.behaviorId).not.toBe(child.behaviorId)
    general = { ...general, intents: general.intents!.map(it => ({ ...it, phaseClass: "opening" })) }
    await expect(actors.authorGeneral(author("bad-v4"))).rejects.toMatchObject({ code: "candidate-rejected", message: expect.stringContaining("convert") })
    await expect(actors.mutate(mutation("bad-mutation"))).rejects.toMatchObject({ code: "candidate-rejected", message: expect.stringContaining("convert") })
    const control = createV3PopulationActors(bench.options({ config: { ...bench.options().config, arm: "v3-me-mental" }, strictV3Control: true }))
    await expect(control.authorGeneral(author("bad-control"))).rejects.toMatchObject({ code: "candidate-rejected", message: expect.stringContaining("V3 control") })
    expect(bench.commands.at(-1)!.args).not.toContain("--evolution-v4")
  })

  // ── mutate ────────────────────────────────────────────────────────────

  /** 先造一个 General-only 父代（复用 authorGeneral 的真落盘路径） */
  async function authorParent(bench: Harness, plan: GamePlanV1): Promise<V3PopArtifact> {
    return makeParent(bench, plan)
  }

  async function makeParent(bench: Harness, plan: GamePlanV1): Promise<V3PopArtifact> {
    const actors = createV3PopulationActors(
      bench.options({
        transport: async (command) => {
          bench.commands.push(command)
          await writeDraft(command, plan)
          const out = flagOf(command.args, "--out")!
          await writeFile(
            join(out, "..", "..", "..", V3_POPULATION_AUTHOR_NOTE),
            `${JSON.stringify({ summary: makePublicSummary() })}
`,
            "utf-8",
          )
          return { code: 0, stdout: "", stderr: "", timedOut: false }
        },
      }),
    )
    return actors.authorGeneral({ generation: 0, index: 0, previousMechanisms: [], outDir: join(bench.root, "parent") })
  }

  it("mutate：复用 reflect --patch（General-only），机制变了 + 2–4 句 mutationSummary ⇒ 采纳", async () => {
    const parentPlan = makePlan({ opponent: { kind: "unknown_deck" }, intentId: "setup" })
    const childPlan = makePlan({ opponent: { kind: "unknown_deck" }, intentId: "burst", actionCase: "playCard" })
    const bench = await harness()
    const parent = await authorParent(bench, parentPlan)
    bench.commands.length = 0

    const options = bench.options({
        transport: async (command) => {
          bench.commands.push(command)
          const out = flagOf(command.args, "--out")!
          // reflect 侧：写子代 portfolio（真实 loader 要能吃）
          await mkdir(join(out, "plans"), { recursive: true })
          await writeFile(join(out, "plans", "general.r0.json"), `${JSON.stringify(childPlan, null, 2)}\n`, "utf-8")
          await writeFile(
            join(out, "portfolio.r0.json"),
            `${JSON.stringify({
              version: "PlanPortfolioV1",
              generalPlan: "plans/general.r0.json",
              singles: [],
            }, null, 2)}\n`,
            "utf-8",
          )
          await writeFile(
            join(out, V3_POPULATION_MUTATION_NOTE),
            `${JSON.stringify({ summary: makePublicSummary(), mutationSummary: makeMutationSummary() })}\n`,
            "utf-8",
          )
          return { code: 0, stdout: "", stderr: "", timedOut: false }
        },
      })
    const actors = createV3PopulationActors({ ...options, config: { ...options.config, fastTurns: 12 } })
    const child = await actors.mutate({
      generation: 0,
      neRound: 1,
      parent,
      trainingDirs: [join(bench.root, "e0")],
      outDir: join(bench.root, "child"),
    })

    const command = bench.commands[0]!
    expect(command.args.some((arg: string) => arg.includes("run-plan-reflect"))).toBe(true)
    expect(command.args).toContain("--patch")
    expect(command.args).toContain("--evolution-v3")
    expect(flagOf(command.args, "--portfolio")).toBe(parent.portfolio)
    expect(flagOf(command.args, "--round")).toBe("0") // = generation（证据 E_g），不是 neRound
    expect(flagOf(command.args, "--turns")).toBe("12")
    expect(command.args).toContain("--population-mutation-note")

    expect(child.mechanism).not.toBe(parent.mechanism)
    expect(child.mutationSummary).toContain("reserve budget")
    const loaded = await loadPortfolioWithValidation(child.portfolio)
    expect(loaded.portfolio.singles).toHaveLength(0)
  })


  it("mutate：`--round` 恒为 generation（E_g），g2 的第 3 个 child 也必须是 2 而不是 3", async () => {
    const parentPlan = makePlan({ opponent: { kind: "unknown_deck" } })
    const childPlan = makePlan({ opponent: { kind: "unknown_deck" }, intentId: "burst" })
    const bench = await harness()
    const parent = await authorParent(bench, parentPlan)
    bench.commands.length = 0
    const actors = createV3PopulationActors(
      bench.options({
        transport: async (command) => {
          bench.commands.push(command)
          const out = flagOf(command.args, "--out")!
          await mkdir(join(out, "plans"), { recursive: true })
          await writeFile(join(out, "plans", "general.r2.json"), `${JSON.stringify(childPlan, null, 2)}
`, "utf-8")
          await writeFile(
            join(out, "portfolio.r2.json"),
            `${JSON.stringify({ version: "PlanPortfolioV1", generalPlan: "plans/general.r2.json", singles: [] })}
`,
            "utf-8",
          )
          await writeFile(
            join(out, V3_POPULATION_MUTATION_NOTE),
            `${JSON.stringify({ summary: makePublicSummary(), mutationSummary: makeMutationSummary() })}
`,
            "utf-8",
          )
          return { code: 0, stdout: "", stderr: "", timedOut: false }
        },
      }),
    )
    // generation=2（证据池 E_2），neRound=3（NE 子代序号）——签名里两者都在，但 --round 只能取 generation
    const child = await actors.mutate({
      generation: 2,
      neRound: 3,
      parent,
      trainingDirs: [join(bench.root, "e2")],
      outDir: join(bench.root, "g2-child3"),
    })
    expect(flagOf(bench.commands[0]!.args, "--round")).toBe("2")
    expect(flagOf(bench.commands[0]!.args, "--round")).not.toBe("3")
    expect(flagOf(bench.commands[0]!.args, "--turns")).toBe("8")
    expect(child.plan.planId).toBe(childPlan.planId)
  })

  it("mutate：prob 臂传 --v3-prob-tool 且不触碰 V3 关闭的 --note-file（检查点由 reflect 系统提示词注入）", async () => {
    const parentPlan = makePlan({ opponent: { kind: "unknown_deck" }, intentId: "setup" })
    const childPlan = makePlan({ opponent: { kind: "unknown_deck" }, intentId: "burst", actionCase: "playCard" })
    const bench = await harness()
    const parent = await authorParent(bench, parentPlan)
    const options = bench.options({
      transport: async (command) => {
        bench.commands.push(command)
        const out = flagOf(command.args, "--out")!
        await mkdir(join(out, "plans"), { recursive: true })
        await writeFile(join(out, "plans", "general.r0.json"), `${JSON.stringify(childPlan, null, 2)}\n`)
        await writeFile(join(out, "portfolio.r0.json"), `${JSON.stringify({ version: "PlanPortfolioV1", generalPlan: "plans/general.r0.json", singles: [] }, null, 2)}\n`)
        await writeFile(join(out, V3_POPULATION_MUTATION_NOTE), `${JSON.stringify({ summary: makePublicSummary(), mutationSummary: makeMutationSummary() })}\n`)
        return { code: 0, stdout: "", stderr: "", timedOut: false }
      },
    })
    const actors = createV3PopulationActors({ ...options, config: { ...options.config, arm: "v3-me-tool-prob" } })
    await actors.mutate({ generation: 0, neRound: 1, parent, trainingDirs: [join(bench.root, "e0")], outDir: join(bench.root, "prob-child") })
    const command = bench.commands.at(-1)!
    expect(command.args).toContain("--v3-sandbox")
    expect(command.args).toContain("--v3-prob-tool")
    expect(flagOf(command.args, "--note-file")).toBeUndefined()
    expect(command.args).not.toContain("--v3-telemetry-tool")
  })

  it("telemetryTool 开启时：mutate 传 --v3-telemetry-tool，authorGeneral/refreshSingles 传 --v3-telemetry-prompt；关闭时都不传", async () => {
    const parentPlan = makePlan({ opponent: { kind: "unknown_deck" }, intentId: "setup" })
    const childPlan = makePlan({ opponent: { kind: "unknown_deck" }, intentId: "burst", actionCase: "playCard" })
    const bench = await harness()
    const options = bench.options({
      transport: async (command) => {
        bench.commands.push(command)
        const stage = command.stage
        const out = flagOf(command.args, "--out")!
        if (stage === "author-general") {
          await writeDraft(command, parentPlan)
          await writeFile(join(out, "..", "..", "..", V3_POPULATION_AUTHOR_NOTE), `${JSON.stringify({ summary: makePublicSummary() })}\n`, "utf-8")
        } else if (stage === "author-single") {
          const opponent = flagOf(command.args, "--opponent-deck")!
          await writeDraft(command, makePlan({ opponent: { kind: "known_deck", deckCode: opponent } }))
        } else if (stage === "reflect") {
          await mkdir(join(out, "plans"), { recursive: true })
          await writeFile(join(out, "plans", "general.r0.json"), `${JSON.stringify(childPlan, null, 2)}\n`)
          await writeFile(join(out, "portfolio.r0.json"), `${JSON.stringify({ version: "PlanPortfolioV1", generalPlan: "plans/general.r0.json", singles: [] }, null, 2)}\n`)
          await writeFile(join(out, V3_POPULATION_MUTATION_NOTE), `${JSON.stringify({ summary: makePublicSummary(), mutationSummary: makeMutationSummary() })}\n`)
        }
        return { code: 0, stdout: "", stderr: "", timedOut: false }
      },
    })
    const onActors = createV3PopulationActors({ ...options, config: { ...options.config, arm: "v3-me-tool-prob", telemetryTool: true } })
    const parent = await onActors.authorGeneral({ generation: 0, index: 0, previousMechanisms: [], outDir: join(bench.root, "on-g0") })
    expect(bench.commands.at(-1)!.args).toContain("--v3-telemetry-prompt")
    await onActors.mutate({ generation: 0, neRound: 1, parent, trainingDirs: [join(bench.root, "e0")], outDir: join(bench.root, "on-mut") })
    expect(bench.commands.at(-1)!.args).toContain("--v3-telemetry-tool")
    await onActors.refreshSingles({ generation: 1, general: parent, outDir: join(bench.root, "on-singles") })
    expect(bench.commands.at(-1)!.args).toContain("--v3-telemetry-prompt")

    const offStart = bench.commands.length
    const offActors = createV3PopulationActors({ ...options, config: { ...options.config, arm: "v3-me-tool-prob" } })
    const offParent = await offActors.authorGeneral({ generation: 0, index: 1, previousMechanisms: [], outDir: join(bench.root, "off-g0") })
    await offActors.mutate({ generation: 0, neRound: 2, parent: offParent, trainingDirs: [join(bench.root, "e0")], outDir: join(bench.root, "off-mut") })
    await offActors.refreshSingles({ generation: 1, general: offParent, outDir: join(bench.root, "off-singles") })
    for (const cmd of bench.commands.slice(offStart)) {
      expect(cmd.args).not.toContain("--v3-telemetry-prompt")
      expect(cmd.args).not.toContain("--v3-telemetry-tool")
    }
  })

  it("authorGeneral：stratifiedDiversity 默认不写 guidance；开启时在 population.exclude.json 写入分层引导", async () => {
    const parentPlan = makePlan({ opponent: { kind: "unknown_deck" } })
    const bench = await harness()
    const actors = createV3PopulationActors(
      bench.options({
        transport: async (command) => {
          const out = flagOf(command.args, "--out")!
          await writeDraft(command, parentPlan)
          await writeFile(join(out, "..", "..", "..", V3_POPULATION_AUTHOR_NOTE), `${JSON.stringify({ summary: makePublicSummary() })}\n`, "utf-8")
          return { code: 0, stdout: "", stderr: "", timedOut: false }
        },
      }),
    )
    const offDir = join(bench.root, "strat-off")
    await actors.authorGeneral({ generation: 0, index: 0, previousMechanisms: [], outDir: offDir })
    const offExclude = JSON.parse(await readFile(join(offDir, "population.exclude.json"), "utf-8")) as Record<string, unknown>
    expect(offExclude.stratifiedGuidance).toBeUndefined()

    const onDir = join(bench.root, "strat-on")
    await actors.authorGeneral({
      generation: 0,
      index: 1,
      previousMechanisms: ["prior-mech"],
      stratifiedDiversity: true,
      outDir: onDir,
    })
    const onExclude = JSON.parse(await readFile(join(onDir, "population.exclude.json"), "utf-8")) as Record<string, unknown>
    expect(typeof onExclude.stratifiedGuidance).toBe("string")
    expect(String(onExclude.stratifiedGuidance)).toContain("persistent-status producer → consumer synergy")
  })

  it("mutate：机制没变 ⇒ 拒（只改措辞不算变异）", async () => {
    const parentPlan = makePlan({ opponent: { kind: "unknown_deck" } })
    const bench = await harness()
    const parent = await authorParent(bench, parentPlan)
    const actors = createV3PopulationActors(
      bench.options({
        transport: async (command) => {
          const out = flagOf(command.args, "--out")!
          await mkdir(join(out, "plans"), { recursive: true })
          await writeFile(join(out, "plans", "general.r0.json"), `${JSON.stringify(parentPlan, null, 2)}\n`, "utf-8")
          await writeFile(
            join(out, "portfolio.r0.json"),
            `${JSON.stringify({ version: "PlanPortfolioV1", generalPlan: "plans/general.r0.json", singles: [] })}\n`,
            "utf-8",
          )
          await writeFile(
            join(out, V3_POPULATION_MUTATION_NOTE),
            `${JSON.stringify({ summary: makePublicSummary(), mutationSummary: makeMutationSummary() })}\n`,
            "utf-8",
          )
          return { code: 0, stdout: "", stderr: "", timedOut: false }
        },
      }),
    )
    // 零语义改动是**子代内容**不合格（换一稿可能真的改了）⇒ 可恢复，不是基础设施故障
    const sameError = await actors.mutate({ generation: 0, neRound: 1, parent, trainingDirs: [join(bench.root, "e0")], outDir: join(bench.root, "same") })
      .then(() => null, (caught: unknown) => caught)
    const sameActorError = sameError as V3ActorError
    expect(sameActorError.code).toBe("candidate-rejected")
    expect(isV3PopRecoverable(sameActorError)).toBe(true)
    expect(classifyV3PopError(sameActorError).basis).toBe("actor")
  })

  it("mutate：缺 mutationSummary ⇒ 拒（模型自述是硬要求）", async () => {
    const parentPlan = makePlan({ opponent: { kind: "unknown_deck" } })
    const childPlan = makePlan({ opponent: { kind: "unknown_deck" }, intentId: "burst" })
    const bench = await harness()
    const parent = await authorParent(bench, parentPlan)
    const actors = createV3PopulationActors(
      bench.options({
        transport: async (command) => {
          const out = flagOf(command.args, "--out")!
          await mkdir(join(out, "plans"), { recursive: true })
          await writeFile(join(out, "plans", "general.r0.json"), `${JSON.stringify(childPlan, null, 2)}\n`, "utf-8")
          await writeFile(
            join(out, "portfolio.r0.json"),
            `${JSON.stringify({ version: "PlanPortfolioV1", generalPlan: "plans/general.r0.json", singles: [] })}\n`,
            "utf-8",
          )
          return { code: 0, stdout: "", stderr: "", timedOut: false }
        },
      }),
    )
    // 2–4 句自述是模型的**内容义务**，缺失属内容拒绝 ⇒ 可恢复
    const noSumError = await actors.mutate({ generation: 0, neRound: 1, parent, trainingDirs: [join(bench.root, "e0")], outDir: join(bench.root, "nosum") })
      .then(() => null, (caught: unknown) => caught)
    const noSumActorError = noSumError as V3ActorError
    expect(noSumActorError.code).toBe("candidate-rejected")
    expect(isV3PopRecoverable(noSumActorError)).toBe(true)
    expect(classifyV3PopError(noSumActorError).basis).toBe("actor")
  })

  it("mutate：父代不是 General-only ⇒ 拒（Singles 只走 refreshSingles）", async () => {
    const bench = await harness()
    const actors = createV3PopulationActors(bench.options())
    const parentManifest = join(bench.root, "two-layer", "portfolio.r0.json")
    await mkdir(join(bench.root, "two-layer", "plans"), { recursive: true })
    const general = makePlan({ opponent: { kind: "unknown_deck" } })
    const single = makePlan({ opponent: { kind: "known_deck", deckCode: OPP_DECK_A } })
    await writeFile(join(bench.root, "two-layer", "plans", "general.r0.json"), `${JSON.stringify(general)}\n`, "utf-8")
    await writeFile(join(bench.root, "two-layer", "plans", "single-a.r0.json"), `${JSON.stringify(single)}\n`, "utf-8")
    await writeFile(
      parentManifest,
      `${JSON.stringify({
        version: "PlanPortfolioV1",
        generalPlan: "plans/general.r0.json",
        singles: [{ label: "a", opponentDeckCode: OPP_DECK_A, planRef: "plans/single-a.r0.json" }],
      })}\n`,
      "utf-8",
    )
    const parent = { behaviorId: "x", dir: join(bench.root, "two-layer"), portfolio: parentManifest }
    await expect(
      actors.mutate({ generation: 0, neRound: 1, parent, trainingDirs: [join(bench.root, "e0")], outDir: join(bench.root, "out") }),
    ).rejects.toMatchObject({ code: "invalid-input" })
    expect(bench.commands).toHaveLength(0)
  })

  // ── refreshSingles ────────────────────────────────────────────────────

  it("refreshSingles：按对手并行刷新，产出 general + 全部 singles 的可装载树", async () => {
    const generalPlan = makePlan({ opponent: { kind: "unknown_deck" } })
    const bench = await harness()
    const parent = await authorParent(bench, generalPlan)

    const seen: string[] = []
    const actors = createV3PopulationActors(
      bench.options({
        transport: async (command) => {
          const opponent = flagOf(command.args, "--opponent-deck")!
          seen.push(opponent)
          const plan = makePlan({ opponent: { kind: "known_deck", deckCode: opponent } })
          await writeDraft(command, plan)
          expect(flagOf(command.args, "--population-th-forward")).toBeTruthy()
          return { code: 0, stdout: "", stderr: "", timedOut: false }
        },
      }),
    )
    const outDir = join(bench.root, "publish")
    const published = await actors.refreshSingles({ generation: 0, general: parent, outDir })
    expect(measureWordsOf(published.thoughtSummary)).toBeGreaterThanOrEqual(200)
    expect(JSON.parse(await readFile(join(outDir, V3_POPULATION_SINGLES_NOTE), "utf8")).summary).toBe(published.thoughtSummary)
    expect(published.plan.planId).toBe(generalPlan.planId)
    expect(seen.sort()).toEqual([OPP_DECK_A, OPP_DECK_B].sort())

    const loaded = await loadPortfolioWithValidation(published.portfolio)
    expect(loaded.portfolio.singles.map((single) => single.label).sort()).toEqual(["a", "b"])
    expect(loaded.portfolio.general.planId).toBe(generalPlan.planId)
    expect(published.mechanism).toBe(v3PopulationMechanismOf(loaded.portfolio.general))
    expect(published.path).toBe(published.portfolio)
    expect(published.hash).toBe(published.behaviorId)
  })

  it("refreshSingles：prob 臂把 --v3-prob-tool 与 known_deck 对手上下文传到每个 Single", async () => {
    const bench = await harness()
    const parent = await authorParent(bench, makePlan({ opponent: { kind: "unknown_deck" } }))
    const options = bench.options()
    const actors = createV3PopulationActors({
      ...options,
      config: { ...options.config, arm: "v3-me-tool-prob" },
      transport: async (command) => {
        bench.commands.push(command)
        const opponent = flagOf(command.args, "--opponent-deck")!
        expect(command.args).toContain("--v3-sandbox")
        expect(command.args).toContain("--v3-prob-tool")
        expect(command.args).toContain("--general-plan")
        await writeDraft(command, makePlan({ opponent: { kind: "known_deck", deckCode: opponent } }))
        return { code: 0, stdout: "", stderr: "", timedOut: false }
      },
    })
    const published = await actors.refreshSingles({ generation: 1, general: parent, outDir: join(bench.root, "prob-singles") })
    const loaded = await loadPortfolioWithValidation(published.portfolio)
    expect(loaded.portfolio.singles).toHaveLength(2)
    for (const single of loaded.portfolio.singles) {
      expect(single.plan.context.opponent).toEqual({ kind: "known_deck", deckCode: single.opponentDeckCode })
    }
  })

  it("refreshSingles：某个 Single 失败 ⇒ 整次失败（不发布少层的树）", async () => {
    const generalPlan = makePlan({ opponent: { kind: "unknown_deck" } })
    const bench = await harness()
    const parent = await authorParent(bench, generalPlan)
    const actors = createV3PopulationActors(
      bench.options({
        transport: async (command) => {
          if (flagOf(command.args, "--opponent-deck") === OPP_DECK_B) {
            return { code: 3, stdout: "", stderr: "boom", timedOut: false }
          }
          await writeDraft(command, makePlan({ opponent: { kind: "known_deck", deckCode: OPP_DECK_A } }))
          return { code: 0, stdout: "", stderr: "", timedOut: false }
        },
      }),
    )
    await expect(
      actors.refreshSingles({ generation: 0, general: parent, outDir: join(bench.root, "partial") }),
    ).rejects.toMatchObject({ code: "command-failed" })
  })

  it("refreshSingles：general 已经是双层树 ⇒ 拒", async () => {
    const bench = await harness()
    const actors = createV3PopulationActors(bench.options())
    const generalPlan = makePlan({ opponent: { kind: "unknown_deck" } })
    const single = makePlan({ opponent: { kind: "known_deck", deckCode: OPP_DECK_A } })
    const dir = join(bench.root, "two")
    await mkdir(join(dir, "plans"), { recursive: true })
    await writeFile(join(dir, "plans", "general.r0.json"), `${JSON.stringify(generalPlan)}\n`, "utf-8")
    await writeFile(join(dir, "plans", "single-a.r0.json"), `${JSON.stringify(single)}\n`, "utf-8")
    await writeFile(
      join(dir, "portfolio.r0.json"),
      `${JSON.stringify({
        version: "PlanPortfolioV1",
        generalPlan: "plans/general.r0.json",
        singles: [{ label: "a", opponentDeckCode: OPP_DECK_A, planRef: "plans/single-a.r0.json" }],
      })}\n`,
      "utf-8",
    )
    const general = { behaviorId: "x", dir, portfolio: join(dir, "portfolio.r0.json") }
    await expect(
      actors.refreshSingles({ generation: 0, general, outDir: join(bench.root, "pub") }),
    ).rejects.toMatchObject({ code: "invalid-input" })
  })

  // ── 内容拒绝 vs 原因未知（生产形状；只信落盘闸旁档，不嗅探 stderr）──────

  it("旁档说'产出过但被判不合格'（author 质量门路径，exit 1）⇒ candidate-rejected", async () => {
    const bench = await harness()
    const stderr = ["landing: artifact quality turn_cap_draft (…)", "model says: SECRET-PROMPT-FRAGMENT"].join(String.fromCharCode(10))
    const actors = createV3PopulationActors(bench.options({
      transport: async (command) => {
        // author 的质量门拒绝：产物被清理 ⇒ planWritten=false，但 terminatedBy 仍是
        // turn_cap_draft（≠ failed ⇒ 说明模型确实产出了稿，只是不合格）
        const out = flagOf(command.args, "--out")!
        await mkdir(dirname(`${out}.harness.json`), { recursive: true })
        await writeFile(`${out}.harness.json`, `${JSON.stringify({ planWritten: false, salvage: false, admissible: false, terminatedBy: "turn_cap_draft" })}
`, "utf-8")
        return { code: 1, stdout: "", stderr, timedOut: false }
      },
    }))
    const error = await actors.authorGeneral({ generation: 0, index: 0, previousMechanisms: [], outDir: join(bench.root, "reject-a") })
      .then(() => null, (caught: unknown) => caught)
    expect(error).toBeInstanceOf(V3ActorError)
    const actorError = error as V3ActorError
    expect(actorError.code).toBe("candidate-rejected")
    // 私有内容（stderr：可能是 provider 诊断 / 提示词片段）不得进 message
    expect(actorError.message).not.toContain("SECRET-PROMPT-FRAGMENT")
    expect(classifyV3PopError(actorError).disposition).toBe("recoverable")
  })

  it("旁档说'已产出但不准入'（salvage/near-degenerate，exit 0）⇒ candidate-rejected，且不进种群", async () => {
    const bench = await harness()
    const plan = makePlan({ opponent: { kind: "unknown_deck" } })
    const actors = createV3PopulationActors(bench.options({
      transport: async (command) => {
        await writeDraft(command, plan)
        const out = flagOf(command.args, "--out")!
        await writeFile(`${out}.harness.json`, `${JSON.stringify({ planWritten: true, salvage: true, admissible: false, terminatedBy: "turn_cap_draft" })}
`, "utf-8")
        return { code: 0, stdout: "", stderr: "", timedOut: false }
      },
    }))
    const error = await actors.authorGeneral({ generation: 0, index: 0, previousMechanisms: [], outDir: join(bench.root, "salvage") })
      .then(() => null, (caught: unknown) => caught)
    const actorError = error as V3ActorError
    expect(actorError.code).toBe("candidate-rejected")
    expect(classifyV3PopError(actorError).disposition).toBe("recoverable")
  })

  it("非零退出 + 旁档 terminatedBy=failed（或没有旁档）⇒ command-failed + fatal（绝不重试）", async () => {
    const bench = await harness()
    const cases = [
      { name: "429", stderr: "Error: 429 Too Many Requests (retry after 3s)", sidecar: { planWritten: false, terminatedBy: "failed" } },
      { name: "budget", stderr: "[v3-budget] call-limit reached: refusing to dispatch", sidecar: { planWritten: false, terminatedBy: "failed" } },
      { name: "unknown-stop", stderr: "", sidecar: { planWritten: false, admissible: false, terminatedBy: "module_error" } },
      { name: "failed-partial", stderr: "", sidecar: { planWritten: true, admissible: false, terminatedBy: "failed" } },
      { name: "econnreset", stderr: "Error: read ECONNRESET", sidecar: null },
      { name: "503", stderr: "Error: 503 Service Unavailable", sidecar: null },
    ] as const
    for (const item of cases) {
      const actors = createV3PopulationActors(bench.options({
        transport: async (command) => {
          if (item.sidecar !== null) {
            const out = flagOf(command.args, "--out")!
            await mkdir(dirname(`${out}.harness.json`), { recursive: true })
            await writeFile(`${out}.harness.json`, `${JSON.stringify(item.sidecar)}
`, "utf-8")
          }
          return { code: 1, stdout: "", stderr: item.stderr, timedOut: false }
        },
      }))
      const error = await actors.authorGeneral({
        generation: 0, index: 0, previousMechanisms: [], outDir: join(bench.root, `unknown-${item.name}`),
      }).then(() => null, (caught: unknown) => caught)
      expect(error, item.name).toBeInstanceOf(V3ActorError)
      const actorError = error as V3ActorError
      expect(actorError.code, item.name).toBe("command-failed")
      expect(actorError.message, item.name).not.toContain("429 Too Many Requests")
      expect(actorError.message, item.name).not.toContain("[v3-budget]")
      expect(classifyV3PopError(actorError).disposition, item.name).toBe("fatal")
    }
  })

  it("子进程 exit 0 但草稿内容不合格（V1 / 换牌组）⇒ candidate-rejected", async () => {
    const bench = await harness()
    const cases: Array<{ name: string; plan: GamePlanV1 }> = [
      { name: "v1", plan: { ...makePlan({ opponent: { kind: "unknown_deck" } }), version: "GamePlanV1" } as unknown as GamePlanV1 },
      {
        name: "other-deck",
        plan: {
          ...makePlan({ opponent: { kind: "unknown_deck" } }),
          context: { gameVersion: GAME_VERSION, deckCode: OPP_DECK_A, opponent: { kind: "unknown_deck" } },
        } as unknown as GamePlanV1,
      },
    ]
    for (const item of cases) {
      const actors = createV3PopulationActors(bench.options({
        transport: async (command) => {
          await writeDraft(command, item.plan)
          return { code: 0, stdout: "", stderr: "", timedOut: false }
        },
      }))
      const error = await actors.authorGeneral({
        generation: 0, index: 0, previousMechanisms: [], outDir: join(bench.root, `bad-${item.name}`),
      }).then(() => null, (caught: unknown) => caught)
      const actorError = error as V3ActorError
      expect(actorError.code, item.name).toBe("candidate-rejected")
      expect(classifyV3PopError(actorError).disposition, item.name).toBe("recoverable")
    }
  })

  it("mutate：portfolio 旁档说'已产出但不准入' ⇒ candidate-rejected（salvage 树不进种群）", async () => {
    const bench = await harness()
    const parent = await authorParent(bench, makePlan({ opponent: { kind: "unknown_deck" } }))
    const actors = createV3PopulationActors(bench.options({
      transport: async (command) => {
        const out = flagOf(command.args, "--out")!
        await mkdir(out, { recursive: true })
        await writeFile(join(out, "reflect.harness.json"), `${JSON.stringify({ planWritten: true, salvage: true, admissible: false, terminatedBy: "turn_cap_draft" })}
`, "utf-8")
        return { code: 0, stdout: "", stderr: "", timedOut: false }
      },
    }))
    const error = await actors.mutate({
      generation: 0,
      neRound: 1,
      parent,
      trainingDirs: [join(bench.root, "e0")],
      outDir: join(bench.root, "child-reject"),
    }).then(() => null, (caught: unknown) => caught)
    const actorError = error as V3ActorError
    expect(actorError.code).toBe("candidate-rejected")
    expect(classifyV3PopError(actorError).disposition).toBe("recoverable")
  })

  // ── 内容拒绝的四个真实来源：码 + 可恢复判定 ──────────────────────────────

  it("authorGeneral：TH 缺失（模型没写公共说明）⇒ candidate-rejected", async () => {
    const plan = makePlan({ opponent: { kind: "unknown_deck" } })
    const bench = await harness({ author: async (command) => { await writeDraft(command, plan) } })
    const actors = createV3PopulationActors(bench.options())
    const error = await actors.authorGeneral({ generation: 0, index: 0, previousMechanisms: [], outDir: join(bench.root, "no-th") })
      .then(() => null, (caught: unknown) => caught)
    const actorError = error as V3ActorError
    expect(actorError.code).toBe("candidate-rejected")
    expect(isV3PopRecoverable(actorError)).toBe(true)
  })

  it("authorGeneral：TH 旁档 schema 不合格（version 错）⇒ candidate-rejected", async () => {
    const plan = makePlan({ opponent: { kind: "unknown_deck" } })
    const bench = await harness({
      author: async (command) => {
        await writeDraft(command, plan)
        const out = flagOf(command.args, "--out")!
        await writeFile(
          join(out, "..", "..", "..", V3_POPULATION_AUTHOR_NOTE),
          `${JSON.stringify({ version: "wrong-schema", planId: plan.planId, summary: makePublicSummary(), measuredWords: Math.round(measureWordsOf(makePublicSummary()) * 10) / 10 })}
`,
          "utf-8",
        )
      },
    })
    const actors = createV3PopulationActors(bench.options())
    const error = await actors.authorGeneral({ generation: 0, index: 0, previousMechanisms: [], outDir: join(bench.root, "bad-th") })
      .then(() => null, (caught: unknown) => caught)
    const actorError = error as V3ActorError
    expect(actorError.code).toBe("candidate-rejected")
    expect(isV3PopRecoverable(actorError)).toBe(true)
  })

  // ── terminatedBy=failed 的两侧判据（合规耗尽 vs 模型调用失败）──────────

  it("旁档：agent-loop 的两条固定轮次耗尽原因 ⇒ candidate-rejected（逐字 allowlist）", async () => {
    // 正向 allowlist：只有这两条固定文本算"内容耗尽"，其余一律 fatal
    for (const [index, reason] of V3_HARNESS_TURN_CAP_REASONS.entries()) {
      const bench = await harness()
      const actors = createV3PopulationActors(bench.options({
        transport: async (command) => {
          const out = flagOf(command.args, "--out")!
          await mkdir(dirname(`${out}.harness.json`), { recursive: true })
          await writeFile(`${out}.harness.json`, `${JSON.stringify({
            planWritten: false,
            terminatedBy: "failed",
            drafts: 3,
            finalAttempts: 3,
            error: reason,
          })}
`, "utf-8")
          return { code: 1, stdout: "", stderr: "", timedOut: false }
        },
      }))
      const error = await actors.authorGeneral({
        generation: 0, index: 0, previousMechanisms: [], outDir: join(bench.root, `turn-cap-${index}`),
      }).then(() => null, (caught: unknown) => caught)
      const actorError = error as V3ActorError
      expect(actorError.code, reason).toBe("candidate-rejected")
      expect(isV3PopRecoverable(actorError), reason).toBe(true)
    }
  })

  it("旁档：轮次耗尽但零 draft / 全是错误命令 ⇒ 同样算内容耗尽（可恢复）", async () => {
    // 父 agent 明确的口径：turn cap 命中"轮次耗尽且无任何通过校验的 draft"时，即使
    // drafts=0（每轮都是协议错误命令），也属内容侧耗尽——判据只看那条固定文本，不看计数。
    const bench = await harness()
    const actors = createV3PopulationActors(bench.options({
      transport: async (command) => {
        const out = flagOf(command.args, "--out")!
        await mkdir(dirname(`${out}.harness.json`), { recursive: true })
        await writeFile(`${out}.harness.json`, `${JSON.stringify({
          planWritten: false,
          terminatedBy: "failed",
          drafts: 0,
          finalAttempts: 0,
          protocolErrors: 5,
          error: "轮次耗尽且无任何通过校验的 draft",
        })}
`, "utf-8")
        return { code: 1, stdout: "", stderr: "", timedOut: false }
      },
    }))
    const error = await actors.authorGeneral({ generation: 0, index: 0, previousMechanisms: [], outDir: join(bench.root, "zero-draft") })
      .then(() => null, (caught: unknown) => caught)
    const actorError = error as V3ActorError
    expect(actorError.code).toBe("candidate-rejected")
    expect(isV3PopRecoverable(actorError)).toBe(true)
  })

  it("旁档：已出草稿后遇到未知新错误（不在 allowlist）⇒ command-failed + fatal", async () => {
    // 关键安全线：drafts>0 **不能**证明失败在内容侧——模型出过稿之后仍可能撞上模块/预算/
    // 基础设施故障。未知 error 文本一律 fatal，绝不因为"有过草稿"就重试。
    for (const [index, reason] of [
      "module registry unavailable: EMFILE",
      "[v3-budget] call-limit reached: refusing to dispatch",
      "some brand-new failure we have never classified",
    ].entries()) {
      const bench = await harness()
      const actors = createV3PopulationActors(bench.options({
        transport: async (command) => {
          const out = flagOf(command.args, "--out")!
          await mkdir(dirname(`${out}.harness.json`), { recursive: true })
          await writeFile(`${out}.harness.json`, `${JSON.stringify({
            planWritten: false,
            terminatedBy: "failed",
            drafts: 2,
            finalAttempts: 2,
            error: reason,
          })}
`, "utf-8")
          return { code: 1, stdout: "", stderr: "", timedOut: false }
        },
      }))
      const error = await actors.authorGeneral({
        generation: 0, index: 0, previousMechanisms: [], outDir: join(bench.root, `unknown-${index}`),
      }).then(() => null, (caught: unknown) => caught)
      const actorError = error as V3ActorError
      expect(actorError.code, reason).toBe("command-failed")
      expect(isV3PopRecoverable(actorError), reason).toBe(false)
    }
  })

  it("旁档：模型调用失败文本（429）⇒ fatal（不在 allowlist，无需任何前缀规则）", async () => {
    const bench = await harness()
    const actors = createV3PopulationActors(bench.options({
      transport: async (command) => {
        const out = flagOf(command.args, "--out")!
        await mkdir(dirname(`${out}.harness.json`), { recursive: true })
        await writeFile(`${out}.harness.json`, `${JSON.stringify({
          planWritten: false,
          terminatedBy: "failed",
          drafts: 2,
          finalAttempts: 2,
          error: "LLM 调用失败（第 3 轮）：429 Too Many Requests",
        })}
`, "utf-8")
        return { code: 1, stdout: "", stderr: "", timedOut: false }
      },
    }))
    const error = await actors.authorGeneral({ generation: 0, index: 0, previousMechanisms: [], outDir: join(bench.root, "request-failed") })
      .then(() => null, (caught: unknown) => caught)
    const actorError = error as V3ActorError
    expect(actorError.code).toBe("command-failed")
    expect(isV3PopRecoverable(actorError)).toBe(false)
  })

  it("漂移守卫：agent-loop 的两条轮次耗尽原因仍与常量逐字一致", async () => {
    // allowlist 是跨模块契约（那两条文本写死在 agent-loop 里）。改名/改字会让 allowlist
    // 失效（内容耗尽被误判 fatal）或误命中；这条守卫让漂移在测试期就炸。
    const source = await readFile(new URL("../cli/agent-loop.ts", import.meta.url), "utf-8")
    for (const reason of V3_HARNESS_TURN_CAP_REASONS) {
      expect(source, reason).toContain(`stats.error = "${reason}"`)
    }
  })
})
