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
 * plan:batch 的显式 seed 清单与种子池标签窄测试：
 * - 纯函数：`expandBatchGameSlots` 走 seeds 而不是 seedBase 梯；config 校验；
 * - 真机：2 局对局的 perGame/trace 实际使用 seeds（不是 seedBase+）、写 seedPool 标签。
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { type DeckConfig } from "@gi-tcg/core"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import {
  expandBatchGameSlots,
  runPlanBatch,
  validateBatchRuntimeConfig,
  type PlanBatchConfig,
} from "./batch-runner.js"
import { loadPlanBatchRunInputs } from "./cli/run-plan-batch.js"
import type { GamePlanV1 } from "./game-plan-v1.js"

const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

function planOf(planId: string, deckCode: string): GamePlanV1 {
  const deck = DEFAULT_ASSETS_MANAGER.decode(deckCode) as DeckConfig
  return {
    version: "GamePlanV1",
    planId,
    parentPlanId: null,
    createdAt: "2026-11-04T00:00:00.000Z",
    author: "test",
    context: { deckCode, opponent: { kind: "known_deck", deckCode: DECK1 } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [{ characterDefId: deck.characters[0], reason: "首发一号位" }], mulligan: [], reroll: [] },
    phases: [],
    rules: [{ priority: 90, when: [{ field: "dice.total", op: "<=", value: 2 }], then: { action_case: "declareEnd" }, reason: "骰尽结束回合" }],
    fallback: { policy: "conservative" },
  }
}

const SEEDS = [900_101, 900_102]
const POOL = { poolId: "V2", pool: "rating" as const, deriveVersion: 1, frozenAt: "2026-11-04T00:00:00.000Z" }

describe("expandBatchGameSlots × seeds（不使用 seedBase 梯）", () => {
  it("缺省：seedBase+i；给出 seeds：逐局用 seeds[i]（side 仍按 alternateFirstPlayer 交替）", () => {
    const legacy = expandBatchGameSlots({ games: 2, seedBase: 777, alternateFirstPlayer: true })
    expect(legacy.map((slot) => slot.seed)).toEqual([777, 778])
    const explicit = expandBatchGameSlots({
      games: 2,
      seedBase: 777,
      alternateFirstPlayer: true,
      seeds: SEEDS,
    })
    expect(explicit.map((slot) => [slot.seed, slot.planSide])).toEqual([
      [SEEDS[0], 0],
      [SEEDS[1], 1],
    ])
    expect(explicit.map((slot) => slot.seed)).not.toContain(777)
  })

  it("seeds 长度/重复/非法值 ⇒ 运行期 fail-fast", () => {
    expect(() => expandBatchGameSlots({
      games: 1,
      seedBase: 1,
      alternateFirstPlayer: true,
      seeds: SEEDS,
    })).toThrow(/games 必须 = seeds 数/)
    expect(() => expandBatchGameSlots({
      games: 2,
      seedBase: 1,
      alternateFirstPlayer: true,
      seeds: [SEEDS[0]!, SEEDS[0]!],
    })).toThrow(/不能有重复/)
    expect(() => expandBatchGameSlots({
      games: 1,
      seedBase: 1,
      alternateFirstPlayer: true,
      seeds: [1.5],
    })).toThrow(/安全整数/)
  })

  it("config 校验：seeds 必须与 games 匹配、seedPool 必须绑定 seeds 且字段齐全", () => {
    const base = {
      opponent: { type: "baseline" },
      games: 2,
      seedBase: 1,
      alternateFirstPlayer: true,
      outDir: "output/x",
    }
    expect(validateBatchRuntimeConfig({ ...base, seeds: SEEDS, seedPool: POOL }).errors).toEqual([])
    expect(validateBatchRuntimeConfig({ ...base, seeds: SEEDS, games: 3 }).errors.join("\n")).toMatch(/games 必须 = seeds 数/)
    expect(validateBatchRuntimeConfig({ ...base, seedPool: POOL }).errors.join("\n")).toMatch(/需要同时给出 config.seeds/)
    expect(validateBatchRuntimeConfig({
      ...base,
      seeds: SEEDS,
      seedPool: { ...POOL, frozenAt: "not-a-time" },
    }).errors.join("\n")).toMatch(/frozenAt/)
  })
})

describe("plan:batch CLI 装载：config 的 seeds / seedPool 原样保留", () => {
  it("loadPlanBatchRunInputs 读出显式清单与池标签（供 main 传给 runPlanBatch）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "plan-batch-seedpools-cli-"))
    try {
      const planPath = join(dir, "plan.json")
      writeFileSync(planPath, `${JSON.stringify(planOf("seedpoolcli1", DECK0), null, 2)}\n`, "utf-8")
      const configPath = join(dir, "config.json")
      mkdirSync(dir, { recursive: true })
      writeFileSync(configPath, `${JSON.stringify({
        planFile: planPath,
        opponent: { type: "baseline" },
        opponentDeckCode: DECK1,
        games: SEEDS.length,
        seedBase: 777,
        seeds: SEEDS,
        seedPool: POOL,
        alternateFirstPlayer: true,
        outDir: join(dir, "run"),
      }, null, 2)}\n`, "utf-8")
      const inputs = await loadPlanBatchRunInputs({ configPath, force: false, allowOpponentMismatch: false })
      expect(inputs.config.seeds).toEqual(SEEDS)
      expect(inputs.config.seedPool).toEqual(POOL)
      expect(inputs.config.games).toBe(SEEDS.length)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe("真机：显式 seeds 实际进入对局与产物", () => {
  it("2 局 perGame/trace 的 seed = seeds，且落 seedPool / deriveVersion", async () => {
    const dir = mkdtempSync(join(tmpdir(), "plan-batch-seedpools-"))
    try {      const config: PlanBatchConfig = {
        plan: planOf("seedpoolmain1", DECK0),
        opponent: { type: "baseline" },
        opponentDeckCode: DECK1,
        games: SEEDS.length,
        seedBase: 777,
        seeds: SEEDS,
        seedPool: POOL,
        alternateFirstPlayer: true,
        concurrency: 2,
        outDir: dir,
      }
      const summary = await runPlanBatch(config)
      expect(summary.perGame.map((game) => [game.seed, game.planSide])).toEqual([
        [SEEDS[0], 0],
        [SEEDS[1], 1],
      ])
      expect(summary.perGame.map((game) => game.seed)).not.toContain(777)
      expect(summary.seeds).toEqual(SEEDS)
      expect(summary.seedPool).toEqual(POOL)
      expect(summary.perGame.every((game) => game.seedPool?.poolId === "V2")).toBe(true)
      expect(summary.perGame.every((game) => game.deriveVersion === 1)).toBe(true)
      for (const [index, seed] of SEEDS.entries()) {
        const trace = JSON.parse(await readFile(
          join(dir, `game-${String(index + 1).padStart(4, "0")}`, "plan_trace.json"),
          "utf-8",
        )) as { seed?: number; seedPool?: { poolId?: string }; deriveVersion?: number }
        expect(trace.seed).toBe(seed)
        expect(trace.seedPool?.poolId).toBe("V2")
        expect(trace.deriveVersion).toBe(1)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)
})
