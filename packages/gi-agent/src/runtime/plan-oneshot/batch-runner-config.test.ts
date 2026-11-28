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
 * plan:batch 运行时校验 + 批跑元数据/确定性的回归测试（2026-09-21 P2 工具审计修复）：
 *
 * - **H1/H2/H3**：`validateBatchRuntimeConfig`（opponent 闭集 / games / seedBase /
 *   concurrency / gameVersion 白名单 / outDir）——此前 `opponent.type` 拼错会静默落到
 *   baseline 分支、`games`/`seedBase` 缺失会 NaN 进种子、`gameVersion` 写错会静默用
 *   最新数据开局。
 * - **F9**：`parsePlanBatchArgs` 未知旗标报错（`unknown flag: --xxx`）+ `unknownPlanBatchConfigKeys`。
 * - **H5**：真实引擎 `opponent.type="plan"` + `alternateFirstPlayer` —— 两侧 trace 的
 *   `deckCodes` 必须一致且等于**实际座位**的牌表序（此前对手侧写死未交换的顺序）。
 * - **H6**：同 config 同 seedBase 在 concurrency 1 vs 2 下 `summary.json` **逐字节**一致
 *   （聚合映射按确定序落盘）；另加纯函数层"输入顺序无关"钉扎。
 * - **D-8**：镜像局两侧 trace 的 `opponentPolicy` 归一为同一形态（同一关系不写两种标签）。
 */

import { describe, expect, it } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { readFile, readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CURRENT_VERSION, deserializeGameStateLog, exposeState, type DeckConfig } from "@gi-tcg/core"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import {
  BATCH_OPPONENT_TYPES,
  aggregateTraceSummaries,
  parsePlanBatchArgs,
  runPlanBatch,
  unknownPlanBatchConfigKeys,
  validateBatchRuntimeConfig,
} from "./batch-runner.js"
import type { GamePlanV1 } from "./game-plan-v1.js"
import { planStateSignature } from "./fields.js"
import getData from "@gi-tcg/data"

const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

/** 最小可跑 V1 计划（opening.chooseActive 指名本牌表首发角色；其余走 fallback 基线） */
function planOf(planId: string, deckCode: string, opponent: GamePlanV1["context"]["opponent"]): GamePlanV1 {
  const deck = DEFAULT_ASSETS_MANAGER.decode(deckCode) as DeckConfig
  return {
    version: "GamePlanV1",
    planId,
    parentPlanId: null,
    createdAt: "2026-09-21T00:00:00.000Z",
    author: "test",
    context: { deckCode, opponent },
    predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [{ characterDefId: deck.characters[0], reason: "首发一号位" }], mulligan: [], reroll: [] },
    phases: [],
    rules: [{ priority: 90, when: [{ field: "dice.total", op: "<=", value: 2 }], then: { action_case: "declareEnd" }, reason: "骰尽结束回合" }],
    fallback: { policy: "conservative" },
  }
}

interface TraceMeta {
  side: 0 | 1
  deckCodes: [string, string] | null
  opponentPolicy: string
}

async function readTrace(runDir: string, game: string, name: string): Promise<TraceMeta> {
  return JSON.parse(await readFile(join(runDir, game, name), "utf-8")) as TraceMeta
}

describe("validateBatchRuntimeConfig（H1/H2/H3：config 运行时校验）", () => {
  const valid = {
    opponent: { type: "mirror" },
    games: 16,
    seedBase: 99770010,
    concurrency: 4,
    gameVersion: "v4.8.0",
    alternateFirstPlayer: true,
    outDir: "output/x",
  }

  it("全合法 ⇒ 无 errors；opponent 归一化", () => {
    const r = validateBatchRuntimeConfig(valid)
    expect(r.errors).toEqual([])
    expect(r.warnings).toEqual([])
    expect(r.opponent).toEqual({ type: "mirror" })
  })

  it("opponent.type 闭集：拼错/缺失/非对象一律 fail-fast，并列出可选值", () => {
    const bad = validateBatchRuntimeConfig({ ...valid, opponent: { type: "mirro" } })
    expect(bad.errors).toHaveLength(1)
    expect(bad.errors[0]).toContain("config.opponent.type 非法")
    for (const t of BATCH_OPPONENT_TYPES) expect(bad.errors[0]).toContain(t)
    expect(validateBatchRuntimeConfig({ ...valid, opponent: {} }).errors[0]).toContain("config.opponent.type 非法")
    expect(validateBatchRuntimeConfig({ ...valid, opponent: "mirror" }).errors[0]).toContain("config.opponent 必须是对象")
  })

  it("opponent.type=\"plan\" 必须有非空 planFile", () => {
    const r = validateBatchRuntimeConfig({ ...valid, opponent: { type: "plan" } })
    expect(r.errors).toHaveLength(1)
    expect(r.errors[0]).toContain("planFile")
    expect(validateBatchRuntimeConfig({ ...valid, opponent: { type: "plan", planFile: "p.json" } }).errors).toEqual([])
  })

  it("opponent 缺省（基线缺省形态）⇒ 归一为 baseline + warning（不阻断）", () => {
    const r = validateBatchRuntimeConfig({ ...valid, opponent: undefined })
    expect(r.errors).toEqual([])
    expect(r.warnings.join(" ")).toContain("baseline")
    expect(r.opponent).toEqual({ type: "baseline" })
  })

  it("games 必须正整数、seedBase 必须整数、concurrency 若给必须正整数", () => {
    expect(validateBatchRuntimeConfig({ ...valid, games: 0 }).errors[0]).toContain("config.games")
    expect(validateBatchRuntimeConfig({ ...valid, games: 1.5 }).errors[0]).toContain("config.games")
    expect(validateBatchRuntimeConfig({ ...valid, games: undefined }).errors[0]).toContain("config.games")
    expect(validateBatchRuntimeConfig({ ...valid, seedBase: 1.5 }).errors[0]).toContain("config.seedBase")
    expect(validateBatchRuntimeConfig({ ...valid, seedBase: "99770010" }).errors[0]).toContain("config.seedBase")
    expect(validateBatchRuntimeConfig({ ...valid, concurrency: 0 }).errors[0]).toContain("config.concurrency")
    // 缺省 concurrency / alternateFirstPlayer / gameVersion 均合法
    const minimal = { opponent: { type: "baseline" }, games: 1, seedBase: 1, outDir: "o" }
    expect(validateBatchRuntimeConfig(minimal).errors).toEqual([])
  })

  it("gameVersion 必须过 VERSIONS 白名单（未知串拒绝，不静默回落最新数据）", () => {
    const r = validateBatchRuntimeConfig({ ...valid, gameVersion: "v9.9.9" })
    expect(r.errors).toHaveLength(1)
    expect(r.errors[0]).toContain("config.gameVersion")
    expect(r.errors[0]).toContain("v9.9.9")
    expect(validateBatchRuntimeConfig({ ...valid, gameVersion: 4.8 }).errors[0]).toContain("必须是版本串")
    expect(validateBatchRuntimeConfig({ ...valid, gameVersion: CURRENT_VERSION }).errors).toEqual([])
  })

  it("outDir 必填；alternateFirstPlayer / opponentDeckCode 类型校验", () => {
    expect(validateBatchRuntimeConfig({ ...valid, outDir: undefined }).errors[0]).toContain("config.outDir")
    expect(validateBatchRuntimeConfig({ ...valid, outDir: "" }).errors[0]).toContain("config.outDir")
    expect(validateBatchRuntimeConfig({ ...valid, alternateFirstPlayer: "yes" }).errors[0]).toContain("alternateFirstPlayer")
    expect(validateBatchRuntimeConfig({ ...valid, opponentDeckCode: "" }).errors[0]).toContain("opponentDeckCode")
  })

  it("多问题一次全列（不是只报第一条）", () => {
    const r = validateBatchRuntimeConfig({ opponent: { type: "nope" }, games: -1, seedBase: 0.5, outDir: 1 })
    expect(r.errors.length).toBeGreaterThanOrEqual(4)
  })
})

describe("plan:batch CLI argv / config 键（F9）", () => {
  it("已知旗标 + 位置参数；pnpm 的裸 -- 被过滤", () => {
    expect(parsePlanBatchArgs(["--", "cfg.json"])).toEqual({ configPath: "cfg.json", force: false, allowOpponentMismatch: false })
    expect(parsePlanBatchArgs(["cfg.json", "--force", "--allow-opponent-mismatch"])).toEqual({
      configPath: "cfg.json", force: true, allowOpponentMismatch: true,
    })
  })

  it("未知旗标 ⇒ unknown flag: --xxx；多余位置参数 / 缺 config 也报错", () => {
    expect(() => parsePlanBatchArgs(["cfg.json", "--froce"])).toThrow(/unknown flag: --froce/)
    expect(() => parsePlanBatchArgs(["cfg.json", "extra.json"])).toThrow(/extra positional argument/)
    expect(() => parsePlanBatchArgs(["--force"])).toThrow(/usage/)
  })

  it("未知顶层 config 键列表（保持文件内顺序；合法键不出现）", () => {
    const keys = unknownPlanBatchConfigKeys({ planFile: "p", games: 1, seedBase: 2, outDir: "o", typoKey: 1, another: 2 })
    expect(keys).toEqual(["typoKey", "another"])
    expect(unknownPlanBatchConfigKeys({ planFile: "p", portfolio: "x", force: true, traceSignatures: "lean" })).toEqual([])
  })
})

describe("H5：对手侧 trace 的 deckCodes 按实际座位（真实引擎 plan vs plan）", () => {
  it("alternateFirstPlayer 下两侧 trace 牌表序一致且与座位一致；opponentPolicy 记各自对手", async () => {
    const mainPlan = planOf("h5main000001", DECK0, { kind: "known_deck", deckCode: DECK1 })
    const oppPlan = planOf("h5opp0000001", DECK1, { kind: "known_deck", deckCode: DECK0 })
    const outDir = mkdtempSync(join(tmpdir(), "plan-batch-h5-"))
    try {
      const summary = await runPlanBatch({
        plan: mainPlan,
        opponent: { type: "plan", plan: oppPlan },
        opponentDeckCode: DECK1,
        games: 2,
        seedBase: 515151,
        alternateFirstPlayer: true,
        concurrency: 2,
        outDir,
      })
      expect(summary.games).toBe(2)
      const games = (await readdir(outDir, { withFileTypes: true }))
        .filter((e) => e.isDirectory() && e.name.startsWith("game-"))
        .map((e) => e.name)
        .sort()
      expect(games).toEqual(["game-0001", "game-0002"])
      for (const game of games) {
        const main = await readTrace(outDir, game, "plan_trace.json")
        const side1 = await readTrace(outDir, game, "plan_trace.side1.json")
        // 实际座位（本局主计划执舵 side = trace.side）：side 0 = 主计划牌表
        const expected: [string, string] = main.side === 0 ? [DECK0, DECK1] : [DECK1, DECK0]
        expect(main.deckCodes).toEqual(expected)
        // H5 核心回归：对手侧 trace 此前恒写 [DECK0, DECK1]（奇数局与实际座位相反）
        expect(side1.deckCodes).toEqual(expected)
        expect(side1.side).toBe(main.side === 0 ? 1 : 0)
        // D-8：两侧都是 `<type>:<对手计划 id>` 形态，且指向各自的对手（信息不丢）
        expect(main.opponentPolicy).toBe(`plan:${oppPlan.planId}`)
        expect(side1.opponentPolicy).toBe(`plan:${mainPlan.planId}`)
      }
      // 交替确实生效（否则本回归测不到 planSide=1 的那一局）
      const sides = await Promise.all(games.map(async (g) => (await readTrace(outDir, g, "plan_trace.json")).side))
      expect(new Set(sides)).toEqual(new Set([0, 1]))
    } finally {
      rmSync(outDir, { recursive: true, force: true })
    }
  }, 180000)
})

describe("D-8：镜像局两侧 opponentPolicy 同一形态（真实引擎）", () => {
  it("镜像：主/对手 trace 都写 mirror:<planId>，且不落 plan.side1.json", async () => {
    const plan = planOf("h8mirror0001", DECK0, { kind: "mirror" })
    const outDir = mkdtempSync(join(tmpdir(), "plan-batch-d8-"))
    try {
      await runPlanBatch({
        plan,
        opponent: { type: "mirror" },
        opponentDeckCode: DECK0,
        games: 1,
        seedBase: 616161,
        outDir,
      })
      const main = await readTrace(outDir, "game-0001", "plan_trace.json")
      const side1 = await readTrace(outDir, "game-0001", "plan_trace.side1.json")
      expect(main.opponentPolicy).toBe(`mirror:${plan.planId}`)
      expect(side1.opponentPolicy).toBe(`mirror:${plan.planId}`)
      const files = await readdir(outDir)
      expect(files).not.toContain("plan.side1.json")
    } finally {
      rmSync(outDir, { recursive: true, force: true })
    }
  }, 180000)
})

describe("H6：summary 聚合与并发完成序无关", () => {
  it("纯函数层：同一组 trace 正序/逆序喂入 ⇒ 序列化结果逐字节相同", () => {
    const trace = (perRuleHits: Record<string, number>, perRuleThenMiss: Record<string, number>) => ({
      version: "PlanTraceV1" as const,
      planId: "p1",
      parentPlanId: null,
      seed: 1,
      deckCodes: null,
      side: 0 as const,
      opponentPolicy: "baseline",
      entries: [],
      summary: {
        result: "win" as const,
        rounds: 3,
        decisionCounts: { total: 4, ruleMatched: 2, fallback: 2 },
        coverage: 0.5,
        perMethod: { action: { total: 4, ruleMatched: 2, fallback: 2 }, chooseActive: { total: 1, ruleMatched: 0, fallback: 1 } },
        perRuleHits,
        perRuleThenMiss,
        perRuleThenMissAvailability: {},
        perRuleThenMissPreviewFiltered: {},
        perRuleThenMissDisabled: {},
      },
    })
    const a = trace({ "global:9": 1, "global:3": 2 }, { "global:7": 1, "global:2": 3 })
    const b = trace({ "phase:mid_game:5": 4 }, { "global:1": 1, "global:9": 2 })
    const opts = { planId: "p1", games: 2, seedBase: 9000, gameVersion: CURRENT_VERSION }
    const forward = JSON.stringify(aggregateTraceSummaries([a, b], opts))
    const backward = JSON.stringify(aggregateTraceSummaries([b, a], opts))
    expect(forward).toBe(backward)
    // 键序 = 码位序（不是首次出现序：'global:3' < 'global:9' 与输入顺序无关）
    const parsed = JSON.parse(forward) as { perRuleHits: Record<string, number> }
    expect(Object.keys(parsed.perRuleHits)).toEqual(["global:3", "global:9", "phase:mid_game:5"])
  })

  it("真实引擎：同 config 同 seedBase，concurrency 1 vs 2 的 summary.json 逐字节一致", async () => {
    const plan = planOf("h6det0000001", DECK0, { kind: "known_deck", deckCode: DECK1 })
    const dir1 = mkdtempSync(join(tmpdir(), "plan-batch-h6a-"))
    const dir2 = mkdtempSync(join(tmpdir(), "plan-batch-h6b-"))
    try {
      const base = {
        plan,
        opponent: { type: "baseline" as const },
        opponentDeckCode: DECK1,
        games: 2,
        seedBase: 717171,
        alternateFirstPlayer: true,
      }
      await runPlanBatch({ ...base, concurrency: 1, outDir: dir1 })
      await runPlanBatch({ ...base, concurrency: 2, outDir: dir2 })
      const s1 = await readFile(join(dir1, "summary.json"), "utf-8")
      const s2 = await readFile(join(dir2, "summary.json"), "utf-8")
      expect(s2).toBe(s1)
      // 逐局 trace 也应逐字节一致（并发不改变单局确定性）
      const t1 = await readFile(join(dir1, "game-0001", "plan_trace.json"), "utf-8")
      const t2 = await readFile(join(dir2, "game-0001", "plan_trace.json"), "utf-8")
      expect(t2).toBe(t1)
    } finally {
      rmSync(dir1, { recursive: true, force: true })
      rmSync(dir2, { recursive: true, force: true })
    }
  }, 240000)
})

describe("F1 日志方案 E：game_action_state_log.json（captureActionRpcStates，缺省关）", () => {
  it("默认关闭不创建 sidecar；开启时创建，且 plan_trace / 旧 state log 逐字不变", async () => {
    const plan = planOf("f1log0000001", DECK0, { kind: "known_deck", deckCode: DECK1 })
    const offDir = mkdtempSync(join(tmpdir(), "plan-batch-f1log-off-"))
    const onDir = mkdtempSync(join(tmpdir(), "plan-batch-f1log-on-"))
    const runInto = (outDir: string, captureActionRpcStates?: boolean) =>
      runPlanBatch({
        plan,
        opponent: { type: "baseline" },
        opponentDeckCode: DECK1,
        games: 1,
        seedBase: 717171,
        outDir,
        ...(captureActionRpcStates === true ? { captureActionRpcStates: true } : {}),
      })
    try {
      await runInto(offDir)
      await runInto(onDir, true)

      expect(await readdir(join(offDir, "game-0001"))).not.toContain("game_action_state_log.json")
      expect(await readdir(join(onDir, "game-0001"))).toContain("game_action_state_log.json")

      // 开启前后：trace 与旧 state log 逐字节相同（只多一个独立文件）
      const traceOff = await readFile(join(offDir, "game-0001", "plan_trace.json"), "utf-8")
      const traceOn = await readFile(join(onDir, "game-0001", "plan_trace.json"), "utf-8")
      expect(traceOn).toBe(traceOff)
      const logOff = await readFile(join(offDir, "game-0001", "game_state_log.json"), "utf-8")
      const logOn = await readFile(join(onDir, "game-0001", "game_state_log.json"), "utf-8")
      expect(logOn).toBe(logOff)
      // sidecar 不渗进旧日志
      expect(logOn).not.toContain("search-behavior-action-rpc-states")

      const sidecar = JSON.parse(
        await readFile(join(onDir, "game-0001", "game_action_state_log.json"), "utf-8"),
      ) as {
        schemaVersion: string
        snapshotOnly: boolean
        gameVersion: string
        coreVersion: string
        frames: Array<{ side: 0 | 1; actionOrdinal: number }>
        serialized: { log: unknown[] }
      }
      expect(sidecar.schemaVersion).toBe("search-behavior-action-rpc-states/1")
      expect(sidecar.snapshotOnly).toBe(true)
      expect(sidecar.gameVersion).toBe(CURRENT_VERSION)
      expect(typeof sidecar.coreVersion).toBe("string")
      expect(sidecar.frames.length).toBe(sidecar.serialized.log.length)
      for (const side of [0, 1] as const) {
        const ordinals = sidecar.frames
          .filter((frame) => frame.side === side)
          .map((frame) => frame.actionOrdinal)
        expect(ordinals).toEqual(ordinals.map((_, index) => index))
      }
      // planSide 侧的帧数必须与该侧 trace 的 method=action 条目数一致
      const trace = JSON.parse(traceOn) as {
        side: 0 | 1
        entries: Array<{ method?: string }>
      }
      const planActionEntries = trace.entries.filter((entry) => entry.method === "action").length
      expect(planActionEntries).toBeGreaterThan(0)
      const framesOfPlanSide = sidecar.frames.filter((frame) => frame.side === trace.side)
      expect(framesOfPlanSide.length).toBe(planActionEntries)
      // 关键正确性：sidecar 里的权威状态签名 == t21 写进 trace 的 action stateSignature
      // （同一 `game.state`，逐 ordinal 对齐）。这条同时证明 sidecar 不是"回合初始化前"的暂停状态。
      const restored = deserializeGameStateLog(
        getData(CURRENT_VERSION),
        sidecar.serialized as never,
      )
      const globalIndexByOrdinal = sidecar.frames
        .map((frame, index) => ({ ...frame, index }))
        .filter((frame) => frame.side === trace.side)
      const actionEntries = (trace as { entries: Array<{ method?: string; stateSignature?: string }> }).entries
        .filter((entry) => entry.method === "action")
      actionEntries.forEach((entry, ordinal) => {
        const frameIndex = globalIndexByOrdinal[ordinal]!.index
        const restoredEntry = restored[frameIndex]!
        expect(
          planStateSignature(exposeState(trace.side, restoredEntry.state)),
        ).toBe(entry.stateSignature)
      })
    } finally {
      rmSync(offDir, { recursive: true, force: true })
      rmSync(onDir, { recursive: true, force: true })
    }
  }, 240000)
})
