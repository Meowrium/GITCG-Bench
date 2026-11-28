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
 * plan:batch × GamePlanV2（P1 交付 6 / 设计 §9.2 项 5 的实测清单）。
 *
 * 排查结论（只读排查 batch-runner.ts + 实测）：
 * - 归档：`runBatchImpl` 用 `JSON.stringify(plan, null, 2)` 原样写 `plan.side0.json`
 *   （无字段白名单/无 schema 重投影）⇒ **intents 本来就完整归档**，不需要新 sidecar；
 * - 装载：`loadPlanWithValidation` = normalizePlanNumericFields → decodeDeckOf →
 *   validateGamePlan；P0 起 validateGamePlan 认 `version === "GamePlanV2"`（V1–V11），
 *   且 normalize 的 `structuredClone` 保留 `intents` ⇒ 校验/装载**当时已可过**；
 *   缺口只有类型面（签名写死 GamePlanV1）与运行时（PlanPlayerIO 不读 intents）；
 * - 本次最小改动：`loadPlanWithValidation` / `PlanBatchConfig.plan` / opponent.plan /
 *   PlanPlayerIO 的 plan 参数放宽到 `AnyGamePlanV1V2`（行为面零改），运行时按 §4.2
 *   执行意图层并落 trace 两键；`plan.side0.json` 逐字节保留 intents。
 *
 * 本文件是端到端机检：V2 计划文件 → loadPlanWithValidation → runPlanBatch（真实引擎）
 * → run 目录归档 + `game-0001/plan_trace.json` 的 intent 键与 `intent:<id>:global:<p>`
 * 命中键。
 */

import { describe, expect, it } from "vitest"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { type DeckConfig } from "@gi-tcg/core"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import { loadPlanWithValidation, runPlanBatch } from "./batch-runner.js"
import { validateGamePlan } from "./validate.js"
import type { GamePlanV1 } from "./game-plan-v1.js"
import type { GamePlanV2, PlanIntentV2 } from "./game-plan-v2.js"

const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

const deck0 = DEFAULT_ASSETS_MANAGER.decode(DECK0) as DeckConfig

/** 合法 GamePlanV2（过 §3.4 V1–V11）：一个恒真入口 + 判定 + horizon + 局部规则 */
function v2Plan(): GamePlanV2 {
  const base: Omit<GamePlanV1, "version"> = {
    planId: "v2batch000001",
    parentPlanId: null,
    createdAt: "2026-09-15T00:00:00.000Z",
    author: "manual",
    context: { deckCode: DECK0, opponent: { kind: "mirror" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: ["测试威胁"] },
    opening: {
      chooseActive: [{ characterDefId: deck0.characters[0], reason: "首发一号位" }],
      mulligan: [],
      reroll: [{ keepElements: ["pyro", "omni"], reason: "保留火骰与万能" }],
    },
    phases: [],
    rules: [
      { priority: 90, when: [{ field: "dice.total", op: "<=", value: 2 }], then: { action_case: "declareEnd" }, reason: "骰尽结束回合" },
    ],
    fallback: { policy: "conservative" },
  }
  const intents: PlanIntentV2[] = [
    {
      id: "setup",
      entry_priority: 100,
      entry_when: [],
      horizon: { min: 1 },
      success_when: [{ field: "round", op: ">=", value: 3 }],
      rules: [
        { priority: 5, then: { action_case: "useSkill", skill_type: "elemental_skill" }, reason: "setup 铺垫" },
      ],
    },
  ]
  return { ...base, version: "GamePlanV2", intents }
}

describe("plan:batch × GamePlanV2（端到端）", () => {
  it("装载/校验：version 判 V2、intents 保留、过 V1–V11", async () => {
    const source = v2Plan()
    const dir = mkdtempSync(join(tmpdir(), "plan-batch-v2-"))
    try {
      const file = join(dir, "plan.v2.json")
      writeFileSync(file, JSON.stringify(source, null, 2), "utf-8")
      const loaded = await loadPlanWithValidation(file)
      expect(loaded.version).toBe("GamePlanV2")
      expect((loaded as GamePlanV2).intents).toEqual(source.intents)
      const validation = validateGamePlan(loaded, { deck: deck0 })
      expect(validation.issues).toEqual([])
      expect(validation.ok).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 60000)

  it("落盘：plan.side0.json 原样归档 intents；plan_trace.json 落 intent 两键与 intent 归因键", async () => {
    const source = v2Plan()
    const srcDir = mkdtempSync(join(tmpdir(), "plan-batch-v2-src-"))
    const outDir = mkdtempSync(join(tmpdir(), "plan-batch-v2-out-"))
    try {
      const file = join(srcDir, "plan.v2.json")
      writeFileSync(file, JSON.stringify(source, null, 2), "utf-8")
      const plan = await loadPlanWithValidation(file)
      const summary = await runPlanBatch({
        plan,
        planFilePath: file,
        opponent: { type: "baseline" },
        opponentDeckCode: DECK1,
        games: 1,
        seedBase: 9301,
        outDir,
      })
      expect(summary.planId).toBe(source.planId)

      // 归档：intents 逐字段保留（batch-runner 不做字段重投影）
      const archived = JSON.parse(await readFile(join(outDir, "plan.side0.json"), "utf-8")) as GamePlanV2
      expect(archived.version).toBe("GamePlanV2")
      expect(archived.intents).toEqual(source.intents)

      // trace：intent 两键 + intent 局部规则归因键进 summary
      const trace = JSON.parse(await readFile(join(outDir, "game-0001", "plan_trace.json"), "utf-8")) as {
        entries: Array<{ method: string; intent?: { id: string | null; transition: string | null; actions: number }; intentVerdict?: { id: string; verdict: string }; matchedRule: { layer?: string; intentId?: string; priority: number } | null }>
        summary: { perRuleHits: Record<string, number> }
      }
      const actions = trace.entries.filter((e) => e.method === "action")
      expect(actions.length).toBeGreaterThan(0)
      // 全部 action 决策点都在意图层下决策（恒真入口 ⇒ 首点即进入；后续停留/判定）
      expect(actions.every((e) => e.intent !== undefined)).toBe(true)
      expect(actions[0].intent).toMatchObject({ id: "setup", transition: "entry", actions: 0 })
      const localHits = actions.filter((e) => e.matchedRule?.layer === "intent")
      expect(localHits.length).toBeGreaterThan(0)
      expect(localHits[0].matchedRule).toMatchObject({ intentId: "setup", priority: 5 })
      expect(trace.summary.perRuleHits["intent:setup:global:5"]).toBeGreaterThan(0)
      // 判定（round>=3 且 min 闸开）在长局里至少触发一次（若对局在 round<3 结束则可能为 0）
      const verdicts = actions.filter((e) => e.intentVerdict !== undefined)
      for (const v of verdicts) expect(v.intentVerdict).toMatchObject({ id: "setup", verdict: "success" })
    } finally {
      rmSync(srcDir, { recursive: true, force: true })
      rmSync(outDir, { recursive: true, force: true })
    }
  }, 120000)
})
