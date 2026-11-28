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
 * plan:rule-ablation CLI 单测（mock 批跑，零真实对局）：
 *
 * 1. 参数解析：未知旗标 / 缺 --prereg / 缺 --out；
 * 2. 预注册身份 / 候选在跑第一局之前 fail-fast（runner 调用次数 = 0）；
 * 3. dry-run：冻结候选与计划、报告全 not-run、runner 零调用；
 * 4. 同 seed/seat 配对 + Bonferroni 分母：2 条规则、α/2，报告给出逐配对读数；
 * 5. 缺失/not-run：臂批跑失败 ⇒ 该臂 not-run，分母不缩小；零差分 ⇒ insufficient。
 */

import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import type { DeckConfig } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import type { GamePlanV1 } from "../game-plan-v1.js"
import type { PlanBatchConfig, PlanBatchSummary } from "../batch-runner.js"
import { computePlanId } from "../validate.js"
import {
  RULE_ABLATION_USAGE,
  parseRuleAblationArgs,
  runRuleAblation,
  runRuleAblationCli,
  type RuleAblationDeps,
} from "./run-plan-rule-ablation.js"

const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"
const deck0 = DEFAULT_ASSETS_MANAGER.decode(DECK0) as DeckConfig
const deck1 = DEFAULT_ASSETS_MANAGER.decode(DECK1) as DeckConfig
const DATA = getData("v4.8.0")

function makePlan(deckCode: string, opponentDeckCode: string, characterDefId: number): GamePlanV1 {
  const plan: GamePlanV1 = {
    version: "GamePlanV1",
    planId: "placeholder",
    parentPlanId: null,
    createdAt: "2026-11-04T00:00:00.000Z",
    author: "manual",
    context: {
      deckCode,
      opponent: { kind: "known_deck", deckCode: opponentDeckCode },
      gameVersion: "v4.8.0",
    },
    predictions: {
      winRateEstimate: 0.5,
      expectedRounds: 6,
      confidence: 0.5,
      keyThreats: ["测试威胁"],
    },
    opening: {
      chooseActive: [{ characterDefId, reason: "首发" }],
      mulligan: [],
      reroll: [{ keepElements: ["pyro", "omni"], reason: "留火骰" }],
    },
    phases: [],
    rules: [
      {
        priority: 90,
        when: [{ field: "dice.total", op: "<=", value: 2 }],
        then: { action_case: "declareEnd" },
        reason: "骰尽结束回合",
      },
      {
        priority: 80,
        when: [{ field: "dice.total", op: "<=", value: 4 }],
        then: { action_case: "declareEnd" },
        reason: "更早收手",
      },
    ],
    fallback: { policy: "conservative" },
  }
  plan.planId = computePlanId(plan)
  return plan
}

const BASE_PLAN = makePlan(DECK0, DECK1, deck0.characters[0]!)
const OPPONENT_PLAN = makePlan(DECK1, DECK0, deck1.characters[0]!)

function sha256Of(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

function writeJson(path: string, value: unknown): { text: string; sha256: string } {
  const text = `${JSON.stringify(value, null, 2)}\n`
  writeFileSync(path, text, "utf-8")
  return { text, sha256: sha256Of(text) }
}

interface World {
  dir: string
  basePath: string
  opponentPath: string
  preregPath: string
  outDir: string
  basePrereg: Record<string, unknown>
}

function makeWorld(): World {
  const dir = mkdtempSync(join(tmpdir(), "rule-ablation-"))
  const basePath = join(dir, "base.json")
  const opponentPath = join(dir, "opponent.json")
  const baseJson = writeJson(basePath, BASE_PLAN)
  const opponentJson = writeJson(opponentPath, OPPONENT_PLAN)
  const preregPath = join(dir, "prereg.json")
  const basePrereg = {
    schema: "rule-ablation-prereg/1",
    experimentId: "cli-unit-test",
    basePlan: { file: basePath, sha256: baseJson.sha256, planId: BASE_PLAN.planId },
    opponent: { type: "plan", file: opponentPath, sha256: opponentJson.sha256, planId: OPPONENT_PLAN.planId },
    side: 0,
    planDeckCode: DECK0,
    opponentDeckCode: DECK1,
    gameVersion: "v4.8.0",
    seedBase: 100,
    games: 16,
    alternateFirstPlayer: true,
    seatPairs: true,
    endpoint: { kind: "winRate" },
    alpha: 0.05,
    rules: [
      { id: "r90", ruleRef: "global:90", op: "remove" },
      { id: "r80", ruleRef: "global:80", op: "remove" },
    ],
    stopRule: "8 games per arm; no interim peeking",
  }
  writeJson(preregPath, basePrereg)
  return { dir, basePath, opponentPath, preregPath, outDir: join(dir, "out"), basePrereg }
}

function cleanup(world: World): void {
  rmSync(world.dir, { recursive: true, force: true })
}

function gameRow(seed: number, planSide: 0 | 1, winner: 0 | 1 | null) {
  return {
    gameDir: `game-${seed}-${planSide}`,
    seed,
    planSide,
    winner,
    rounds: 6,
    coverage: 0.75,
    ruleMatched: 2,
    fallback: 0,
    total: 2,
  }
}

function summaryOf(plan: GamePlanV1, opts: { arm?: boolean; emptyPerGame?: boolean } = {}): PlanBatchSummary {
  const seeds = [100, 101, 102, 103, 104, 105, 106, 107]
  const perGame = seeds.flatMap((seed) => [
    gameRow(seed, 0, opts.arm ? 0 : 1),
    gameRow(seed, 1, opts.arm ? 1 : 0),
  ])
  return {
    planId: plan.planId,
    gameVersion: "v4.8.0",
    games: 16,
    seedBase: 100,
    deriveVersion: 1,
    alternateFirstPlayer: true,
    seatPairs: true,
    wins: 0,
    losses: 0,
    draws: 0,
    winRate: 0.5,
    avgRounds: 6,
    avgCoverage: 0.75,
    fallbackRate: 0,
    perGame: opts.emptyPerGame ? [] : perGame,
  } as unknown as PlanBatchSummary
}

function makeDeps(overrides: Partial<RuleAblationDeps> = {}): { deps: RuleAblationDeps; calls: PlanBatchConfig[] } {
  const calls: PlanBatchConfig[] = []
  const deps: RuleAblationDeps = {
    loadPlan: async (path) => path.includes("opponent") ? OPPONENT_PLAN : BASE_PLAN,
    runBatch: async (config) => {
      calls.push(config)
      const isBase = config.outDir.includes(`${join("base", "games")}`)
      const plan = config.plan as GamePlanV1
      return summaryOf(plan, { arm: !isBase })
    },
    loadData: () => DATA,
    ...overrides,
  }
  return { deps, calls }
}

function argsOf(world: World, dryRun = false) {
  return { preregFile: world.preregPath, outDir: world.outDir, dryRun, concurrency: 1 }
}

describe("parseRuleAblationArgs", () => {
  it("解析 --prereg / --out / --dry-run / --concurrency", () => {
    expect(parseRuleAblationArgs(["--prereg", "p.json", "--out", "out", "--dry-run", "--concurrency", "2"])).toEqual({
      preregFile: "p.json",
      outDir: "out",
      dryRun: true,
      concurrency: 2,
    })
  })

  it("未知旗标 / 位置参数 / 缺必填 都报错（不静默退化）", () => {
    expect(() => parseRuleAblationArgs(["--prereg", "p.json", "--out", "out", "--top", "3"])).toThrow(/未知参数/)
    expect(() => parseRuleAblationArgs(["stray", "--prereg", "p.json", "--out", "out"])).toThrow(/位置参数/)
    expect(() => parseRuleAblationArgs(["--out", "out"])).toThrow(/--prereg/)
    expect(() => parseRuleAblationArgs(["--prereg", "p.json"])).toThrow(/--out/)
    expect(RULE_ABLATION_USAGE).toContain("--dry-run")
  })
})

describe("runRuleAblation：身份/候选 fail-fast（0 局）", () => {
  it("base sha256 不符 ⇒ 抛错，runner 零调用", async () => {
    const world = makeWorld()
    try {
      const { deps, calls } = makeDeps()
      writeJson(world.preregPath, {
        ...world.basePrereg,
        basePlan: { ...(world.basePrereg.basePlan as Record<string, unknown>), sha256: "c".repeat(64) },
      })
      await expect(runRuleAblation(argsOf(world), deps)).rejects.toThrow(/sha256/)
      expect(calls).toHaveLength(0)
    } finally {
      cleanup(world)
    }
  })

  it("ruleRef 不存在 ⇒ 抛错，runner 零调用", async () => {
    const world = makeWorld()
    try {
      const { deps, calls } = makeDeps()
      writeJson(world.preregPath, {
        ...world.basePrereg,
        rules: [{ id: "missing", ruleRef: "global:999", op: "remove" }],
      })
      await expect(runRuleAblation(argsOf(world), deps)).rejects.toThrow(/规则不存在/)
      expect(calls).toHaveLength(0)
    } finally {
      cleanup(world)
    }
  })

  it("revise 无实际内容差异 ⇒ 抛错，runner 零调用", async () => {
    const world = makeWorld()
    try {
      const { deps, calls } = makeDeps()
      writeJson(world.preregPath, {
        ...world.basePrereg,
        rules: [{
          id: "noop",
          ruleRef: "global:80",
          op: "revise",
          revise: { when: BASE_PLAN.rules[1]!.when },
        }],
      })
      await expect(runRuleAblation(argsOf(world), deps)).rejects.toThrow(/没有实质内容差异/)
      expect(calls).toHaveLength(0)
    } finally {
      cleanup(world)
    }
  })

  it("ruleRef 多义 ⇒ 抛错，runner 零调用", async () => {
    const world = makeWorld()
    try {
      const { deps, calls } = makeDeps()
      const ambiguous = makePlan(DECK0, DECK1, deck0.characters[0]!)
      ambiguous.rules = [
        { priority: 9, when: [{ field: "dice.total", op: "<=", value: 1 }], then: { action_case: "declareEnd" }, reason: "a" },
        { priority: 9, when: [{ field: "dice.total", op: "<=", value: 2 }], then: { action_case: "declareEnd" }, reason: "b" },
      ]
      ambiguous.planId = computePlanId(ambiguous)
      const ambiguousJson = writeJson(join(world.dir, "ambiguous.json"), ambiguous)
      writeJson(world.preregPath, {
        ...world.basePrereg,
        basePlan: { file: join(world.dir, "ambiguous.json"), sha256: ambiguousJson.sha256, planId: ambiguous.planId },
        rules: [{ id: "amb", ruleRef: "global:9", op: "remove" }],
      })
      const deps2 = {
        ...deps,
        loadPlan: async (path: string) => path.includes("opponent") ? OPPONENT_PLAN : ambiguous,
      }
      await expect(runRuleAblation(argsOf(world), deps2)).rejects.toThrow(/不唯一/)
      expect(calls).toHaveLength(0)
    } finally {
      cleanup(world)
    }
  })
})

describe("runRuleAblation：dry-run / 同 seed 配对 / 校正 / 缺失", () => {
  it("dry-run：冻结候选与计划、报告全 not-run、runner 零调用", async () => {
    const world = makeWorld()
    try {
      const { deps, calls } = makeDeps()
      const result = await runRuleAblation(argsOf(world, true), deps)
      expect(calls).toHaveLength(0)
      expect(result.report.dryRun).toBe(true)
      expect(result.report.arms.every((arm) => arm.status === "not-run")).toBe(true)
      expect(result.report.correction).toMatchObject({ method: "bonferroni", denominator: 2, adjustedAlpha: 0.025 })
      expect(existsSync(result.frozenCandidatesPath)).toBe(true)
      const frozen = JSON.parse(readFileSync(result.frozenCandidatesPath, "utf-8")) as {
        candidates: Array<{ planId: string; parentPlanId: string; derivedFromPlanId: string | null }>
      }
      expect(frozen.candidates).toHaveLength(2)
      for (const candidate of frozen.candidates) {
        expect(candidate.parentPlanId).toBe(BASE_PLAN.planId)
        expect(candidate.derivedFromPlanId).toBeNull()
        expect(candidate.planId).not.toBe(BASE_PLAN.planId)
      }
      // 冻结候选与臂计划都在开跑前落盘
      const armsDir = join(world.outDir, "arms")
      expect(existsSync(armsDir)).toBe(true)
      expect(readdirSync(armsDir)).toHaveLength(2)
    } finally {
      cleanup(world)
    }
  })

  it("同 seed/seat 配对 + Bonferroni：2 条规则都用 α/2，报告给出正效应", async () => {
    const world = makeWorld()
    try {
      const { deps, calls } = makeDeps()
      const result = await runRuleAblation(argsOf(world), deps)
      expect(calls).toHaveLength(3) // base + 2 arms
      expect(result.report.correction.denominator).toBe(2)
      expect(result.report.correction.adjustedAlpha).toBe(0.025)
      expect(result.report.arms).toHaveLength(2)
      for (const arm of result.report.arms) {
        expect(arm.status).toBe("estimated")
        expect(arm.games.paired).toBe(16)
        expect(arm.effect?.significant).toBe(true)
        expect(arm.effect?.direction).toBe("arm-higher")
        expect(arm.effect?.resamplingUnit).toBe("seed-cluster")
        expect(arm.effect?.signUnit).toBe("seed")
        expect(arm.effect?.clusters).toBe(8)
        expect(arm.effect?.sign.n).toBe(8)
        expect(arm.decision.adjustedAlpha).toBe(0.025)
      }
      // 每批 config 的种子/座次/对手/版本必须完全一致
      const configs = calls.map((config) => ({
        seedBase: config.seedBase,
        games: config.games,
        alternateFirstPlayer: config.alternateFirstPlayer,
        seatPairs: config.seatPairs,
        gameVersion: config.gameVersion,
        opponentDeckCode: config.opponentDeckCode,
      }))
      expect(new Set(configs.map((config) => JSON.stringify(config))).size).toBe(1)
      expect(result.report.integrity.consistent).toBe(true)
      expect(result.report.integrity.deriveVersion).toBe(1)
    } finally {
      cleanup(world)
    }
  })

  it("bash 参数错误走 exit 1（不抛未捕获异常）", async () => {
    await expect(runRuleAblationCli(["--out", "out"])).resolves.toBe(1)
  })

  it("臂与基线的 seedBase/games 坐标不一致 ⇒ not-run（不硬配对）", async () => {
    const world = makeWorld()
    try {
      let call = 0
      const { deps } = makeDeps({
        runBatch: async (config) => {
          call++
          const summary = summaryOf(config.plan as GamePlanV1, { arm: call > 1 })
          return call > 1 ? { ...summary, seedBase: 999 } : summary
        },
      })
      const result = await runRuleAblation(argsOf(world), deps)
      expect(result.report.arms[0]?.status).toBe("not-run")
      expect(result.report.arms[0]?.reason).toContain("run 坐标不一致")
    } finally {
      cleanup(world)
    }
  })

  it("side=1：base/臂都以对手为 side0 计划重跑，从 summary.side1.json 取被测侧读数", async () => {
    const world = makeWorld()
    try {
      const side1Prereg = {
        ...world.basePrereg,
        side: 1,
        endpoint: { kind: "winRate" },
      }
      writeJson(world.preregPath, side1Prereg)
      const calls: PlanBatchConfig[] = []
      const deps: RuleAblationDeps = {
        loadPlan: async (path) => path.includes("opponent") ? OPPONENT_PLAN : BASE_PLAN,
        loadData: () => DATA,
        runBatch: async (config) => {
          calls.push(config)
          const tested = (config.opponent as { plan: GamePlanV1 }).plan
          const summary = summaryOf(tested, { arm: !config.outDir.includes(`${join("base", "games")}`) })
          mkdirSync(config.outDir, { recursive: true })
          writeJson(join(config.outDir, "summary.side1.json"), summary)
          return { ...summary, planId: (config.plan as GamePlanV1).planId } as unknown as PlanBatchSummary
        },
      }
      const result = await runRuleAblation(argsOf(world), deps)
      expect(calls).toHaveLength(3)
      expect(calls.every((config) => (config.plan as GamePlanV1).planId === OPPONENT_PLAN.planId)).toBe(true)
      expect(result.report.identity.opponentPlanId).toBe(OPPONENT_PLAN.planId)
      expect(result.report.arms.every((arm) => arm.status === "estimated")).toBe(true)
    } finally {
      cleanup(world)
    }
  })

  it("机制端点 ruleHits：逐局读 trace 同 seed 配对，臂删规则后命中下降", async () => {
    const world = makeWorld()
    try {
      writeJson(world.preregPath, { ...world.basePrereg, endpoint: { kind: "mechanism", metric: "ruleHits" } })
      const { deps } = makeDeps({
        runBatch: async (config) => {
          const isBase = config.outDir.includes(`${join("base", "games")}`)
          const plan = config.plan as GamePlanV1
          const summary = summaryOf(plan, { arm: !isBase })
          for (const row of summary.perGame) {
            const gameDir = join(config.outDir, row.gameDir)
            mkdirSync(gameDir, { recursive: true })
            const entries = isBase
              ? [
                { matchedRule: { scope: "global", priority: 90 } },
                { matchedRule: { scope: "global", priority: 90 } },
                { matchedRule: { scope: "global", priority: 90 } },
                { matchedRule: { scope: "global", priority: 80 } },
                { matchedRule: { scope: "global", priority: 80 } },
              ]
              : []
            writeJson(join(gameDir, "plan_trace.json"), {
              entries,
              summary: { perRuleHits: isBase ? { "global:90": 3, "global:80": 2 } : {} },
            })
          }
          return summary
        },
      })
      const result = await runRuleAblation(argsOf(world), deps)
      expect(result.report.arms.every((arm) => arm.status === "estimated")).toBe(true)
      expect(result.report.arms.every((arm) => arm.endpoint.metric === "ruleHits")).toBe(true)
      expect(result.report.arms.every((arm) => arm.effect?.direction === "arm-lower")).toBe(true)
      expect(result.report.arms[0]?.games.paired).toBe(16)
    } finally {
      cleanup(world)
    }
  })

  it("deriveVersion 不一致 ⇒ 受影响的臂置 insufficient/descriptive，不许 estimated/significant", async () => {
    const world = makeWorld()
    try {
      const { deps } = makeDeps({
        runBatch: async (config) => {
          const isBase = config.outDir.includes(`${join("base", "games")}`)
          const summary = summaryOf(config.plan as GamePlanV1, { arm: !isBase })
          return { ...summary, deriveVersion: isBase ? 1 : 2 }
        },
      })
      const result = await runRuleAblation(argsOf(world), deps)
      expect(result.report.integrity).toMatchObject({ allPresent: true, consistent: false })
      for (const arm of result.report.arms) {
        expect(arm.status).toBe("insufficient")
        expect(arm.effect?.descriptive).toBe(true)
        expect(arm.effect?.significant).toBe(false)
        expect(arm.decision.direction).toBe("not-distinguishable")
        expect(arm.reason).toContain("deriveVersion 不可比")
      }
    } finally {
      cleanup(world)
    }
  })

  it("base deriveVersion 缺失（旧产物）⇒ 所有臂只作描述", async () => {
    const world = makeWorld()
    try {
      const { deps } = makeDeps({
        runBatch: async (config) => {
          const isBase = config.outDir.includes(`${join("base", "games")}`)
          const summary = summaryOf(config.plan as GamePlanV1, { arm: !isBase })
          return isBase ? { ...summary, deriveVersion: undefined } : summary
        },
      })
      const result = await runRuleAblation(argsOf(world), deps)
      expect(result.report.integrity).toMatchObject({ baseDeriveVersion: null, allPresent: false, consistent: false })
      for (const arm of result.report.arms) {
        expect(arm.status).toBe("insufficient")
        expect(arm.effect?.descriptive).toBe(true)
        expect(arm.effect?.significant).toBe(false)
      }
    } finally {
      cleanup(world)
    }
  })

  it("臂 summary planId ≠ 变体 planId ⇒ not-run", async () => {
    const world = makeWorld()
    try {
      const { deps } = makeDeps({
        runBatch: async (config) => {
          const isBase = config.outDir.includes(`${join("base", "games")}`)
          const summary = summaryOf(config.plan as GamePlanV1, { arm: !isBase })
          return isBase ? summary : { ...summary, planId: "wrong-plan-id" }
        },
      })
      const result = await runRuleAblation(argsOf(world), deps)
      expect(result.report.arms[0]?.status).toBe("not-run")
      expect(result.report.arms[0]?.reason).toContain("planId")
    } finally {
      cleanup(world)
    }
  })

  it("臂 summary seatPairs 与预注册不一致 ⇒ not-run", async () => {
    const world = makeWorld()
    try {
      const { deps } = makeDeps({
        runBatch: async (config) => {
          const isBase = config.outDir.includes(`${join("base", "games")}`)
          const summary = summaryOf(config.plan as GamePlanV1, { arm: !isBase })
          return isBase ? summary : ({ ...summary, seatPairs: false } as unknown as PlanBatchSummary)
        },
      })
      const result = await runRuleAblation(argsOf(world), deps)
      expect(result.report.arms[0]?.status).toBe("not-run")
      expect(result.report.arms[0]?.reason).toContain("seatPairs")
    } finally {
      cleanup(world)
    }
  })

  it("基线 summary planId 不等于 base planId ⇒ 全部 not-run", async () => {
    const world = makeWorld()
    try {
      const { deps } = makeDeps({
        runBatch: async (config) => {
          const isBase = config.outDir.includes(`${join("base", "games")}`)
          const summary = summaryOf(config.plan as GamePlanV1, { arm: !isBase })
          return isBase ? { ...summary, planId: "wrong-base-plan" } : summary
        },
      })
      const result = await runRuleAblation(argsOf(world), deps)
      expect(result.report.arms.every((arm) => arm.status === "not-run")).toBe(true)
      expect(result.report.arms[0]?.reason).toContain("planId")
    } finally {
      cleanup(world)
    }
  })

  it("臂批跑失败 ⇒ 该臂 not-run，校正分母不缩小", async () => {
    const world = makeWorld()
    try {
      let call = 0
      const { deps } = makeDeps({
        runBatch: async (config) => {
          call++
          if (call === 1) return summaryOf(config.plan as GamePlanV1)
          if (call === 2) throw new Error("mock arm crash")
          return summaryOf(config.plan as GamePlanV1, { arm: true })
        },
      })
      const result = await runRuleAblation(argsOf(world), deps)
      expect(result.report.correction.denominator).toBe(2)
      expect(result.report.arms[0]?.status).toBe("not-run")
      expect(result.report.arms[0]?.error).toContain("mock arm crash")
      expect(result.report.arms[1]?.status).toBe("estimated")
    } finally {
      cleanup(world)
    }
  })

  it("逐局差全 0 ⇒ insufficient（不读成“无效果”）", async () => {
    const world = makeWorld()
    try {
      const { deps } = makeDeps({
        runBatch: async (config) => summaryOf(config.plan as GamePlanV1),
      })
      const result = await runRuleAblation(argsOf(world), deps)
      expect(result.report.arms.every((arm) => arm.status === "insufficient")).toBe(true)
      expect(result.report.arms[0]?.reason).toContain("零信息")
    } finally {
      cleanup(world)
    }
  })

  it("臂 perGame 缺失 ⇒ not-run（不补 0）", async () => {
    const world = makeWorld()
    try {
      let call = 0
      const { deps } = makeDeps({
        runBatch: async (config) => {
          call++
          return call === 1
            ? summaryOf(config.plan as GamePlanV1)
            : summaryOf(config.plan as GamePlanV1, { arm: true, emptyPerGame: true })
        },
      })
      const result = await runRuleAblation(argsOf(world), deps)
      expect(result.report.arms[0]?.status).toBe("not-run")
      expect(result.report.arms[0]?.reason).toContain("perGame")
    } finally {
      cleanup(world)
    }
  })
})
