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
// along with this program.  If not, see <https://www.gnu.org/licenses/>.

/**
 * fix④（2026-10-10）**座次成对**（`seatPairs`）回归测试。动因见
 * `output/l1-integration-battles-20261010/OBSERVATIONS.md` §4.2：`alternateFirstPlayer`
 * 下 planSide 是 seed 的确定性函数（seed 奇偶 ⇒ 座次），座次效应与种子效应完全混淆，
 * "同种子跨座次对"在设计上不存在 ⇒ 无法做座次控制的对照分析。
 *
 * 本文件钉住四件事：
 * ① **展开正确性**（纯函数 `expandBatchGameSlots`）：缺省 = 历史公式逐局一致；
 *    `seatPairs` = 每 seed 两局（side0/side1 各一次），`games` = 总局数；
 * ② **单局复现性**（真机引擎）：同一 `(seed, planSide)` 组合在**旧模式**（不传 seatPairs）
 *    与**新模式**下产出同一条对局——`plan_trace.json` 与 `game_state_log.json` 逐字节相同；
 * ③ **缺省 off ⇒ 零变化**：config 校验放行、summary **不落任何 seatPairs 相关新键**；
 *    键序断言按现行 summary 契约（含批跑级 action-only 读数键），不是 seatPairs 的增量；
 * ④ **消费侧口径**（只读 import，不改 `plan-gate.ts` / `run-plan-arena.ts`）：
 *    `plan:arena` 自造的批跑 config 不带 `seatPairs`（恒 `alternateFirstPlayer: true`）；
 *    `plan:gate` 的逐种子配对对重复 seed 是**显式报错**（不会静默丢样本）。
 */

import { describe, expect, it } from "vitest"
import { mkdtempSync, rmSync } from "node:fs"
import { readFile, readdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CURRENT_VERSION, type DeckConfig } from "@gi-tcg/core"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import {
  aggregateTraceSummaries,
  expandBatchGameSlots,
  runPlanBatch,
  unknownPlanBatchConfigKeys,
  validateBatchRuntimeConfig,
} from "./batch-runner.js"
import { seedPairsOf, deriveGateEvidence, type GateSideGame } from "./plan-gate.js"
import { arenaBatchConfigOf } from "./cli/run-plan-arena.js"
import type { GamePlanV1 } from "./game-plan-v1.js"
import type { PlanTraceFile } from "./trace.js"

const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

/** 最小可跑 V1 计划（opening.chooseActive 指名本牌表首发角色；其余走 fallback 基线） */
function planOf(planId: string, deckCode: string, opponent: GamePlanV1["context"]["opponent"]): GamePlanV1 {
  const deck = DEFAULT_ASSETS_MANAGER.decode(deckCode) as DeckConfig
  return {
    version: "GamePlanV1",
    planId,
    parentPlanId: null,
    createdAt: "2026-10-10T00:00:00.000Z",
    author: "test",
    context: { deckCode, opponent },
    predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [{ characterDefId: deck.characters[0], reason: "首发一号位" }], mulligan: [], reroll: [] },
    phases: [],
    rules: [{ priority: 90, when: [{ field: "dice.total", op: "<=", value: 2 }], then: { action_case: "declareEnd" }, reason: "骰尽结束回合" }],
    fallback: { policy: "conservative" },
  }
}

// ── ① 展开正确性 ─────────────────────────────────────────────────────

describe("expandBatchGameSlots：seat × seed 展开（纯函数）", () => {
  it("缺省（不传 seatPairs）：seed = seedBase + i、planSide = alternateFirstPlayer && i%2（历史公式）", () => {
    expect(expandBatchGameSlots({ games: 5, seedBase: 10000, alternateFirstPlayer: true })).toEqual([
      { index: 0, seed: 10000, planSide: 0 },
      { index: 1, seed: 10001, planSide: 1 },
      { index: 2, seed: 10002, planSide: 0 },
      { index: 3, seed: 10003, planSide: 1 },
      { index: 4, seed: 10004, planSide: 0 },
    ])
    // alternateFirstPlayer 缺省 / 显式 false / seatPairs 显式 false ⇒ 恒 side 0（与历史逐局一致）
    const noAlt = [
      { index: 0, seed: 7, planSide: 0 },
      { index: 1, seed: 8, planSide: 0 },
      { index: 2, seed: 9, planSide: 0 },
    ]
    expect(expandBatchGameSlots({ games: 3, seedBase: 7 })).toEqual(noAlt)
    expect(expandBatchGameSlots({ games: 3, seedBase: 7, alternateFirstPlayer: false })).toEqual(noAlt)
    expect(expandBatchGameSlots({ games: 3, seedBase: 7, seatPairs: false })).toEqual(noAlt)
  })

  it("seatPairs：每个 seed 两局（i=2s ⇒ side0、i=2s+1 ⇒ side1），games = 总局数 = 2 × seed 数", () => {
    const slots = expandBatchGameSlots({ games: 6, seedBase: 10000, alternateFirstPlayer: true, seatPairs: true })
    expect(slots).toEqual([
      { index: 0, seed: 10000, planSide: 0 },
      { index: 1, seed: 10000, planSide: 1 },
      { index: 2, seed: 10001, planSide: 0 },
      { index: 3, seed: 10001, planSide: 1 },
      { index: 4, seed: 10002, planSide: 0 },
      { index: 5, seed: 10002, planSide: 1 },
    ])
    // 每 seed 恰好两局且座次互异（"planSide 各一次"）；seed 梯 = seedBase + 0..games/2−1 连续
    const sides = new Map<number, number[]>()
    for (const s of slots) sides.set(s.seed, [...(sides.get(s.seed) ?? []), s.planSide])
    expect([...sides.entries()]).toEqual([[10000, [0, 1]], [10001, [0, 1]], [10002, [0, 1]]])
    expect([...sides.keys()]).toEqual([10000, 10001, 10002])
  })

  it("seatPairs 的 (seed, side) 字面对与缺省模式同源（复现性的展开层前提）", () => {
    const paired = expandBatchGameSlots({ games: 4, seedBase: 10000, alternateFirstPlayer: true, seatPairs: true })
    const legacy = expandBatchGameSlots({ games: 2, seedBase: 10000, alternateFirstPlayer: true })
    // 缺省模式覆盖 (10000, side0) 与 (10001, side1)
    expect(legacy.map((s) => [s.seed, s.planSide])).toEqual([[10000, 0], [10001, 1]])
    // seatPairs 批里这两个字面对分别落在 game-0001 / game-0004（可逐字节对照旧产物）
    expect(paired.find((s) => s.seed === 10000 && s.planSide === 0)?.index).toBe(0)
    expect(paired.find((s) => s.seed === 10001 && s.planSide === 1)?.index).toBe(3)
    // 补充的两局恰是"同种子换座次"（旧模式下不存在的那两局）
    expect(paired.filter((s) => s.seed === 10000).map((s) => s.planSide)).toEqual([0, 1])
    expect(paired.filter((s) => s.seed === 10001).map((s) => s.planSide)).toEqual([0, 1])
  })

  it("seatPairs 先决条件 fail-fast：alternateFirstPlayer 必须 true、games 必须正偶数", () => {
    expect(() => expandBatchGameSlots({ games: 4, seedBase: 1, seatPairs: true })).toThrow(/alternateFirstPlayer/)
    expect(() => expandBatchGameSlots({ games: 4, seedBase: 1, alternateFirstPlayer: false, seatPairs: true }))
      .toThrow(/alternateFirstPlayer/)
    expect(() => expandBatchGameSlots({ games: 3, seedBase: 1, alternateFirstPlayer: true, seatPairs: true }))
      .toThrow(/正偶数/)
    expect(() => expandBatchGameSlots({ games: 0, seedBase: 1, alternateFirstPlayer: true, seatPairs: true }))
      .toThrow(/正偶数/)
    expect(() => expandBatchGameSlots({ games: 2.5, seedBase: 1, alternateFirstPlayer: true, seatPairs: true }))
      .toThrow(/正偶数/)
    // 缺省路径不做这两条校验（games 由 config 校验层看管，历史行为不变）
    expect(() => expandBatchGameSlots({ games: 0, seedBase: 1 })).not.toThrow()
    expect(expandBatchGameSlots({ games: 0, seedBase: 1 })).toEqual([])
  })
})

// ── ③ config 校验（缺省 off ⇒ 零变化；on ⇒ 两条前置条件） ──────────────

describe("validateBatchRuntimeConfig × seatPairs", () => {
  const valid = {
    opponent: { type: "mirror" },
    games: 4,
    seedBase: 10000,
    outDir: "output/x",
    alternateFirstPlayer: true,
  }

  it("缺省 / false / true（合规）均放行；未知键白名单接纳 seatPairs", () => {
    expect(validateBatchRuntimeConfig(valid).errors).toEqual([])
    expect(validateBatchRuntimeConfig({ ...valid, seatPairs: false }).errors).toEqual([])
    expect(validateBatchRuntimeConfig({ ...valid, seatPairs: true }).errors).toEqual([])
    expect(unknownPlanBatchConfigKeys({
      planFile: "p", games: 4, seedBase: 1, outDir: "o", alternateFirstPlayer: true, seatPairs: true,
    })).toEqual([])
  })

  it("seatPairs 非布尔 ⇒ fail-fast", () => {
    const r = validateBatchRuntimeConfig({ ...valid, seatPairs: "yes" })
    expect(r.errors).toHaveLength(1)
    expect(r.errors[0]).toContain("config.seatPairs 必须是布尔")
  })

  it("seatPairs = true 的两条前置条件（alternateFirstPlayer / 偶数 games）⇒ fail-fast 且文案可读", () => {
    const noAlt = validateBatchRuntimeConfig({ ...valid, alternateFirstPlayer: false, seatPairs: true })
    expect(noAlt.errors).toHaveLength(1)
    expect(noAlt.errors[0]).toContain("alternateFirstPlayer = true")

    const odd = validateBatchRuntimeConfig({ ...valid, games: 5, seatPairs: true })
    expect(odd.errors).toHaveLength(1)
    expect(odd.errors[0]).toContain("必须是偶数")

    // 两错并报（不是只报第一条）
    const both = validateBatchRuntimeConfig({ ...valid, games: 3, alternateFirstPlayer: undefined, seatPairs: true })
    expect(both.errors).toHaveLength(2)
  })

  it("games 本身非法时不再叠加偶数文案（避免同一字段两遍报）", () => {
    const r = validateBatchRuntimeConfig({ ...valid, games: 1.5, seatPairs: true })
    expect(r.errors.filter((e) => e.includes("seatPairs"))).toEqual([])
    expect(r.errors.some((e) => e.includes("config.games"))).toBe(true)
  })
})

// ── ③ 聚合路径：缺省 off ⇒ 键不落 ──────────────────────────────────────

/**
 * **旧形态**逐局 trace（无 `actionDecisionCounts` / `nonActionDecisionCounts` 等新键）：
 * 仍覆盖"从 `perMethod` 派生 action-only 读数"的兼容路径（新形态见下面的 action-only 用例）。
 */
function traceOf(seed: number, side: 0 | 1): PlanTraceFile {
  return {
    version: "PlanTraceV1",
    planId: "p1",
    parentPlanId: null,
    seed,
    deckCodes: null,
    side,
    opponentPolicy: "baseline",
    entries: [],
    summary: {
      result: "win",
      rounds: 3,
      decisionCounts: { total: 4, ruleMatched: 1, fallback: 3 },
      coverage: 0.25,
      perMethod: { action: { total: 4, ruleMatched: 1, fallback: 3 } },
      perRuleHits: {},
      perRuleThenMiss: {},
      perRuleThenMissAvailability: {},
      perRuleThenMissPreviewFiltered: {},
      perRuleThenMissDisabled: {},
    },
  }
}

describe("summary 增量键 × seatPairs（聚合路径 offline）", () => {
  const traces = [traceOf(1, 0), traceOf(2, 1)]

  it("缺省 off：seatPairs / perSeat 都不落键，键序 = 现行 summary 契约（含逐方法读数）", () => {
    const off = aggregateTraceSummaries(traces, { planId: "p", games: 2, seedBase: 1, gameVersion: CURRENT_VERSION })
    expect("seatPairs" in off).toBe(false)
    expect("perSeat" in off).toBe(false)
    // 键序（缺省形态的"逐字节不变"在对象层的投影）。`actionDecisionCounts` /
    // `actionFallbackRate` / `nonActionDecisionCounts` 是批跑级 action-only 读数的
    // 现行契约键（trace 侧同名键的聚合；口径见 docs/oracle-free-harness-metrics.md §2），
    // 不是 seatPairs 的增量键 ⇒ 无论 seatPairs 开关都必须落在这里。
    expect(Object.keys(off)).toEqual([
      "planId", "gameVersion", "games", "seedBase", "alternateFirstPlayer",
      "wins", "losses", "draws", "winRate", "avgRounds", "avgCoverage", "fallbackRate",
      "actionDecisionCounts", "actionFallbackRate", "nonActionDecisionCounts",
      "perMethod", "perRuleHits", "perRuleThenMiss", "perRuleThenMissAvailability",
      "perRuleThenMissPreviewFiltered", "perRuleThenMissDisabled", "perGame",
    ])
    // 逐局行也不多键
    expect(Object.keys(off.perGame[0])).toEqual([
      "gameDir", "seed", "planSide", "winner", "rounds", "coverage", "ruleMatched", "fallback", "total",
    ])
    // 真实计算（旧形态 trace：无 actionDecisionCounts 等新键 ⇒ 从 perMethod.action 派生）：
    // 两局各 { total: 4, ruleMatched: 1, fallback: 3 } ⇒ 8 / 2 / 6，兜底率 6/8
    expect(off.actionDecisionCounts).toEqual({ total: 8, ruleMatched: 2, fallback: 6 })
    expect(off.actionFallbackRate).toBe(0.75)
    // 旧形态 fixture 只有 action 方法 ⇒ 非 action 桶为空（落键形态 = `{}`，与 trace 侧一致）
    expect(off.nonActionDecisionCounts).toEqual({})
  })

  it("action-only 读数：新形态 trace 用自身字段、不重复派生，也不被非 action 决策污染", () => {
    // 新形态 trace：显式落 actionDecisionCounts / actionFallbackRate / nonActionDecisionCounts，
    // 且 perMethod.action 刻意写成"错的"值（9/9/0）——聚合必须取显式字段，不能反推 perMethod。
    const t = traceOf(1, 0)
    const actionCounts = { total: 4, ruleMatched: 1, fallback: 3 }
    const chooseActiveCounts = { total: 2, ruleMatched: 2, fallback: 0 }
    const selectCardCounts = { total: 1, ruleMatched: 0, fallback: 1 }
    t.summary.perMethod = {
      action: { total: 9, ruleMatched: 9, fallback: 0 },
      chooseActive: chooseActiveCounts,
      selectCard: selectCardCounts,
    }
    t.summary.actionDecisionCounts = actionCounts
    t.summary.actionFallbackRate = 0.75
    t.summary.nonActionDecisionCounts = { chooseActive: chooseActiveCounts, selectCard: selectCardCounts }
    const s = aggregateTraceSummaries([t], { planId: "p", games: 1, seedBase: 1, gameVersion: CURRENT_VERSION })
    expect(s.actionDecisionCounts).toEqual({ total: 4, ruleMatched: 1, fallback: 3 })
    expect(s.actionFallbackRate).toBe(0.75)
    // 非 action 桶逐方法并列，且不含 action（selectCard 的代选点留在自己的桶里）
    expect(s.nonActionDecisionCounts).toEqual({
      chooseActive: { total: 2, ruleMatched: 2, fallback: 0 },
      selectCard: { total: 1, ruleMatched: 0, fallback: 1 },
    })
    expect(s.nonActionDecisionCounts).not.toHaveProperty("action")
    // 若误按"全方法 perMethod 求和"算，兜底率会是 4/7 ≈ 0.571 ⇒ 上面 0.75 的断言即反例
    expect(s.actionFallbackRate).not.toBe(4 / 7)
  })

  it("seatPairs 透传：落 seatPairs=true + perSeat（分桶只读 perGame 的 planSide/winner）", () => {
    const on = aggregateTraceSummaries(traces, {
      planId: "p", games: 2, seedBase: 1, gameVersion: CURRENT_VERSION, seatPairs: true,
    })
    expect(on.seatPairs).toBe(true)
    // 聚合缝的逐局行 planSide 恒 0、winner 恒 null ⇒ side0 全平局、side1 空桶（形状钉扎）
    expect(on.perSeat).toEqual({
      side0: { games: 2, wins: 0, losses: 0, draws: 2 },
      side1: { games: 0, wins: 0, losses: 0, draws: 0 },
    })
    // 键序：seatPairs / perSeat 紧跟 alternateFirstPlayer（off 形态不受影响）
    expect(Object.keys(on).indexOf("seatPairs")).toBe(Object.keys(on).indexOf("alternateFirstPlayer") + 1)
    expect(Object.keys(on).indexOf("perSeat")).toBe(Object.keys(on).indexOf("seatPairs") + 1)
  })
})

// ── ② 单局复现性（真机引擎：同 (seed, side) 新旧模式逐字节同） ──────────

describe("真机：seatPairs 与缺省模式的 (seed, side) 逐字节复现", () => {
  it("paired/game-0001 ≡ legacy/game-0001（seed,side0）、paired/game-0004 ≡ legacy/game-0002（seed+1,side1）", async () => {
    const mainPlan = planOf("seatpairmain1", DECK0, { kind: "known_deck", deckCode: DECK1 })
    const oppPlan = planOf("seatpairopp01", DECK1, { kind: "known_deck", deckCode: DECK0 })
    const seedBase = 771401
    const legacyDir = mkdtempSync(join(tmpdir(), "plan-batch-seatpairs-legacy-"))
    const pairedDir = mkdtempSync(join(tmpdir(), "plan-batch-seatpairs-on-"))
    try {
      // 旧模式（不传 seatPairs）：games=2 ⇒ (seedBase, side0) @game-0001、(seedBase+1, side1) @game-0002
      const legacy = await runPlanBatch({
        plan: mainPlan,
        opponent: { type: "plan", plan: oppPlan },
        opponentDeckCode: DECK1,
        games: 2,
        seedBase,
        alternateFirstPlayer: true,
        concurrency: 2,
        outDir: legacyDir,
      })
      // 新模式：games=4 ⇒ 2 seeds × 2 座次
      const paired = await runPlanBatch({
        plan: mainPlan,
        opponent: { type: "plan", plan: oppPlan },
        opponentDeckCode: DECK1,
        games: 4,
        seedBase,
        alternateFirstPlayer: true,
        seatPairs: true,
        concurrency: 4,
        outDir: pairedDir,
      })

      // ── 缺省 off ⇒ 产物零变化（不落新键、逐局行形状旧） ──
      expect("seatPairs" in legacy).toBe(false)
      expect("perSeat" in legacy).toBe(false)
      expect(legacy.perGame.map((g) => [g.seed, g.planSide])).toEqual([[seedBase, 0], [seedBase + 1, 1]])

      // ── seatPairs 展开：同一 seed 在两个座次各出现一次 ──
      expect(paired.seatPairs).toBe(true)
      expect(paired.perGame.map((g) => [g.gameDir, g.seed, g.planSide])).toEqual([
        ["game-0001", seedBase, 0],
        ["game-0002", seedBase, 1],
        ["game-0003", seedBase + 1, 0],
        ["game-0004", seedBase + 1, 1],
      ])
      expect((await readdir(pairedDir)).filter((n) => n.startsWith("game-")).sort())
        .toEqual(["game-0001", "game-0002", "game-0003", "game-0004"])

      // ── perSeat 与顶层胜负恒同源 ──
      const seat = paired.perSeat!
      expect(seat.side0.games).toBe(2)
      expect(seat.side1.games).toBe(2)
      expect(seat.side0.wins + seat.side1.wins).toBe(paired.wins)
      expect(seat.side0.losses + seat.side1.losses).toBe(paired.losses)
      expect(seat.side0.draws + seat.side1.draws).toBe(paired.draws)
      expect(paired.wins + paired.losses + paired.draws).toBe(4)

      // ── ② 单局复现性：同 (seed, side) ⇒ 两条产物逐字节相同 ──
      const read = async (dir: string, game: string, name: string): Promise<string> =>
        readFile(join(dir, game, name), "utf-8")
      for (const name of ["plan_trace.json", "game_state_log.json", "plan_trace.side1.json"]) {
        expect(await read(pairedDir, "game-0001", name))
          .toBe(await read(legacyDir, "game-0001", name))
        expect(await read(pairedDir, "game-0004", name))
          .toBe(await read(legacyDir, "game-0002", name))
      }
      // 复现的胜负也必须一致（逐字节已含，显式再钉一层语义）
      const legacyWinner = (seed: number, side: 0 | 1): number | null =>
        legacy.perGame.find((g) => g.seed === seed && g.planSide === side)?.winner ?? null
      expect(paired.perGame.find((g) => g.gameDir === "game-0001")!.winner).toBe(legacyWinner(seedBase, 0))
      expect(paired.perGame.find((g) => g.gameDir === "game-0004")!.winner).toBe(legacyWinner(seedBase + 1, 1))
    } finally {
      rmSync(legacyDir, { recursive: true, force: true })
      rmSync(pairedDir, { recursive: true, force: true })
    }
  }, 300_000)
})

// ── ④ 消费侧口径（只读：plan:arena / plan:gate 不因本键改变） ──────────

describe("消费侧口径（配对粒度不受 seatPairs 影响）", () => {
  it("plan:arena 自造的批跑 config 恒不带 seatPairs（alternateFirstPlayer: true 写死）", () => {
    const cfg = arenaBatchConfigOf({
      planFile: "a.json", opponentPlanFile: "b.json", opponentDeckCode: DECK1,
      games: 6, seedBase: 1000, concurrency: 4, outDir: "output/x",
      gameVersion: "v6.3.0", traceSignatures: "lean",
    })
    expect("seatPairs" in cfg).toBe(false)
    expect(cfg.alternateFirstPlayer).toBe(true)
  })

  it("plan:gate 的逐种子配对：seatPairs 批的重复 seed 被显式报错（不静默丢一条座次）", () => {
    // seatPairs 批的 perGame 形态：同 seed 两行（side0 / side1）
    const pairedBatch: GateSideGame[] = [
      { seed: 10000, planSide: 0, winner: 1, rounds: 8, gameDir: "game-0001" },
      { seed: 10000, planSide: 1, winner: 0, rounds: 7, gameDir: "game-0002" },
    ]
    const r = seedPairsOf(pairedBatch, pairedBatch)
    expect(r.errors.some((e) => e.includes("重复出现"))).toBe(true)
    // 正常（每 seed 一局）的批仍照常配对：seed 10000 侧 0 由败转胜 ⇒ Δ=+1；seed 10001 侧 1 由败转胜 ⇒ Δ=+1
    const ok = seedPairsOf(
      [{ seed: 10000, planSide: 0, winner: 1, rounds: 8 }, { seed: 10001, planSide: 1, winner: 0, rounds: 7 }],
      [{ seed: 10000, planSide: 0, winner: 0, rounds: 6 }, { seed: 10001, planSide: 1, winner: 1, rounds: 9 }],
    )
    expect(ok.errors).toEqual([])
    expect(ok.pairs.map((p) => [p.seed, p.planSide, p.baseScore, p.revisedScore, p.diff])).toEqual([
      [10000, 0, 0, 1, 1],
      [10001, 1, 0, 1, 1],
    ])
  })

  it("plan:gate 的执舵位核验按 seed−seedBase 推期望座次 ⇒ seatPairs 批的第二个座次会被标为不符（显式，不静默）", () => {
    // 口径来源：plan-gate.ts:908 `const i = seed - evidenceSeedBase`（**不是** perGame 行序）
    const d = deriveGateEvidence({
      artifacts: {
        runDir: "fix4-seatpairs",
        summary: {
          planId: "bec939c7bf4c",
          seedBase: 10000,
          games: 4,
          alternateFirstPlayer: true,
          perGame: [
            { gameDir: "game-0001", seed: 10000, planSide: 0 },
            { gameDir: "game-0002", seed: 10000, planSide: 1 },
            { gameDir: "game-0003", seed: 10001, planSide: 0 },
            { gameDir: "game-0004", seed: 10001, planSide: 1 },
          ],
        },
      },
      basePlanId: "bec939c7bf4c",
      gate: { seedBase: 10000, games: 4 },
    })
    // seed−seedBase = 0/1 ⇒ 期望座次恒 0/1；seatPairs 的"同 seed 另一座次"必然进 mismatchedSeeds
    // （seed 10000 的 side1 行、seed 10001 的 side0 行）⇒ 误用 seatPairs 批做配对时是**响亮失败**
    // （叠加 seedPairsOf 的重复 seed error），不会静默丢一个座次
    expect(d.evidence.alternation).toEqual({ perGame: 4, mismatchedSeeds: [10000, 10001], alternateFirstPlayer: true })
  })

  // 口径注记（非断言）：`perSeat` 是**纯聚合读数**、不含 seed 维度 ⇒ 座次效应的
  // **同种子对照**仍须读 `perGame` 的 (seed, planSide) 对（`seedPairsOf` 的配对口径不变）。
  // 另注：`plan:gate` 的 `--games` 语义是"每批局数 = 逐种子配对的对数 × 2"（每方向 games/2 局），
  // 它自造两批、不读本 config 的 `games` ⇒ "games = 总局数"只在本 CLI 内成立，跨工具传参须显式说明。
})
