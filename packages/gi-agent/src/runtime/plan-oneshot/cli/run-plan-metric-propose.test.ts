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

import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { CURRENT_VERSION, type DeckConfig } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import type { GamePlanV1 } from "../game-plan-v1.js"
import type { GamePlanV2, PlanIntentV2 } from "../game-plan-v2.js"
import { PLAN_METRIC_SCHEMA, PLAN_METRIC_SET_SCHEMA, type PlanMetricV1 } from "../metric-plan.js"
import { computePlanId } from "../validate.js"
import {
  PLAN_METRIC_PROPOSE_SCHEMA,
  extractLlmTokenUsage,
  parseMetricProposeArgs,
  runPlanMetricProposeCli,
  validateProposedMetricSet,
  type PlanMetricProposeSidecar,
} from "./run-plan-metric-propose.js"

const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"

const deck0 = DEFAULT_ASSETS_MANAGER.decode(DECK0) as DeckConfig
const gameData = getData(CURRENT_VERSION)
const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeV2Plan(): GamePlanV2 {
  const base: Omit<GamePlanV1, "version"> = {
    planId: "propose-test-v2",
    parentPlanId: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    author: "manual",
    context: { deckCode: DECK0, opponent: { kind: "known_deck", deckCode: DECK1 } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 5, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules: [{ priority: 10, then: { action_case: "declareEnd" }, reason: "end" }],
    fallback: { policy: "conservative" },
  }
  const intents: PlanIntentV2[] = [
    {
      id: "r1_setup",
      entry_priority: 100,
      entry_when: [],
      horizon: { min: 1 },
      success_when: [{ field: "round", op: ">=", value: 4 }],
      rules: [{ priority: 5, when: [], then: { action_case: "useSkill", skill_type: "elemental_skill" }, reason: "e" }],
    },
  ]
  const plan: GamePlanV2 = { version: "GamePlanV2", ...base, intents }
  return { ...plan, planId: computePlanId(plan) }
}

function validThreeMetrics(): PlanMetricV1[] {
  return [
    {
      schema: PLAN_METRIC_SCHEMA,
      id: "m_dealt_r1",
      planVersion: "GamePlanV2",
      layer: "general",
      checkpoint: { round: 1, at: "round-end" },
      view: "decision-side",
      direction: "higher",
      expression: { kind: "mechanic", endpoint: "dealtR1" },
    },
    {
      schema: PLAN_METRIC_SCHEMA,
      id: "m_hp_r1",
      planVersion: "GamePlanV2",
      layer: "general",
      checkpoint: { round: 1, at: "round-end" },
      view: "decision-side",
      direction: "higher",
      expression: { kind: "field", field: "self.active.hp" },
    },
    {
      schema: PLAN_METRIC_SCHEMA,
      id: "m_dice_r2",
      planVersion: "GamePlanV2",
      layer: "general",
      checkpoint: { round: 2, at: "round-action-start" },
      view: "decision-side",
      direction: "higher",
      expression: { kind: "field", field: "dice.total" },
    },
  ]
}

describe("plan:metric-propose", () => {
  it("parseMetricProposeArgs validates required flags and bounds cleanly", () => {
    const parsed = parseMetricProposeArgs([
      "--run-dir",
      "/tmp/run-a,/tmp/run-b",
      "--out",
      "/tmp/metrics.json",
      "--min-metrics",
      "3",
      "--max-metrics",
      "5",
      "--no-thinking",
      "--stream",
    ])
    expect(parsed.runDirs).toEqual(["/tmp/run-a", "/tmp/run-b"])
    expect(parsed.side).toBe(0)
    expect(parsed.layer).toBe("general")
    expect(parsed.thinking).toBe(false)
    expect(parsed.stream).toBe(true)

    expect(() => parseMetricProposeArgs(["--run-dir", "/tmp/a"])).toThrow(/required/)
    expect(() => parseMetricProposeArgs(["--run-dir", "/tmp/a", "--out", "/tmp/m.json", "--bogus", "1"])).toThrow(/unknown flag/)
    expect(() =>
      parseMetricProposeArgs(["--run-dir", "/tmp/a", "--out", "/tmp/m.json", "--min-metrics", "5", "--max-metrics", "3"]),
    ).toThrow(/max-metrics/)
  })

  it("extractLlmTokenUsage handles flat and nested reasoning tokens accurately", () => {
    expect(extractLlmTokenUsage(undefined)).toEqual({
      promptTokens: 0,
      completionTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
    })
    expect(
      extractLlmTokenUsage({
        prompt_tokens: 120,
        completion_tokens: 45,
        completion_tokens_details: { reasoning_tokens: 30 },
        total_tokens: 165,
      }),
    ).toEqual({
      promptTokens: 120,
      completionTokens: 45,
      reasoningTokens: 30,
      totalTokens: 165,
    })
    expect(
      extractLlmTokenUsage({
        input_tokens: 80,
        output_tokens: 20,
        reasoning_tokens: 12,
      }),
    ).toEqual({
      promptTokens: 80,
      completionTokens: 20,
      reasoningTokens: 12,
      totalTokens: 100,
    })
  })

  it("validateProposedMetricSet enforces count, decision-side, round <= 2, direction, and closed schema", () => {
    const deckContext = { characters: deck0.characters, cards: deck0.cards, gameData }
    const baseOpts = {
      expectedPlanVersion: "GamePlanV2" as const,
      expectedLayer: "general" as const,
      minMetrics: 3,
      maxMetrics: 5,
      deckContext,
    }
    const ok = validateProposedMetricSet({ schema: PLAN_METRIC_SET_SCHEMA, metrics: validThreeMetrics() }, baseOpts)
    expect(ok.ok).toBe(true)

    const tooFew = validateProposedMetricSet(
      { schema: PLAN_METRIC_SET_SCHEMA, metrics: validThreeMetrics().slice(0, 2) },
      baseOpts,
    )
    expect(tooFew.ok).toBe(false)

    const omni = validThreeMetrics()
    omni[0] = { ...omni[0]!, view: "omniscient" }
    expect(validateProposedMetricSet({ schema: PLAN_METRIC_SET_SCHEMA, metrics: omni }, baseOpts).ok).toBe(false)

    const lateRound = validThreeMetrics()
    lateRound[0] = { ...lateRound[0]!, checkpoint: { round: 3, at: "round-end" } }
    expect(validateProposedMetricSet({ schema: PLAN_METRIC_SET_SCHEMA, metrics: lateRound }, baseOpts).ok).toBe(false)

    const missingDir = validThreeMetrics()
    delete (missingDir[0] as { direction?: string }).direction
    expect(validateProposedMetricSet({ schema: PLAN_METRIC_SET_SCHEMA, metrics: missingDir }, baseOpts).ok).toBe(false)

    const hiddenField = validThreeMetrics()
    hiddenField[0] = { ...hiddenField[0]!, expression: { kind: "mechanic", endpoint: "winner" as never } }
    expect(validateProposedMetricSet({ schema: PLAN_METRIC_SET_SCHEMA, metrics: hiddenField }, baseOpts).ok).toBe(false)
  })

  it("runPlanMetricProposeCli retries once on invalid proposal, accumulates tokens, and writes artifacts", async () => {
    const dir = await makeTempDir("metric-propose-cli-")
    const runDir = join(dir, "run-0")
    await mkdir(runDir, { recursive: true })
    const plan = makeV2Plan()
    await writeFile(join(runDir, "plan.side0.json"), JSON.stringify(plan))
    await writeFile(
      join(runDir, "summary.json"),
      JSON.stringify({ games: 4, wins: 2, losses: 2, draws: 0, avgRounds: 5, fallbackRate: 0.1 }),
    )

    const outPath = join(dir, "out", "proposed.json")
    const badMetrics = validThreeMetrics().slice(0, 2) // fails minMetrics=3
    const goodSet = { schema: PLAN_METRIC_SET_SCHEMA, metrics: validThreeMetrics() }

    let callIndex = 0
    const res = await runPlanMetricProposeCli(
      ["--run-dir", runDir, "--out", outPath, "--model", "mock-model"],
      {
        chat: async (opts) => {
          callIndex++
          expect(opts.messages?.some((m) => m.content.includes("opponent.hand.0"))).toBe(false)
          if (callIndex === 1) {
            return {
              content: JSON.stringify({ schema: PLAN_METRIC_SET_SCHEMA, metrics: badMetrics }),
              model: "mock-model",
              finishReason: "stop",
              usage: { prompt_tokens: 100, completion_tokens: 40, completion_tokens_details: { reasoning_tokens: 10 }, total_tokens: 140 },
            }
          }
          expect(opts.messages?.[opts.messages.length - 1]?.content).toContain("outside required range")
          return {
            content: JSON.stringify(goodSet),
            model: "mock-model",
            finishReason: "stop",
            usage: { prompt_tokens: 150, completion_tokens: 60, completion_tokens_details: { reasoning_tokens: 25 }, total_tokens: 210 },
          }
        },
      },
    )

    expect(res.calls).toBe(2)
    expect(res.attempts).toBe(2)
    expect(res.usage).toEqual({
      promptTokens: 250,
      completionTokens: 100,
      reasoningTokens: 35,
      totalTokens: 350,
    })
    expect(existsSync(outPath)).toBe(true)
    expect(existsSync(res.promptSidecarPath)).toBe(true)
    const sidecar = JSON.parse(await readFile(res.proposeSidecarPath, "utf-8")) as PlanMetricProposeSidecar
    expect(sidecar.schema).toBe(PLAN_METRIC_PROPOSE_SCHEMA)
    expect(sidecar.metricSetId).toBe(res.metricSetId)
    expect(sidecar.usage).toEqual(res.usage)
    expect(sidecar.calls).toBe(2)
  })

  it("runPlanMetricProposeCli rejects eval artifacts (engine-only) BEFORE calling LLM", async () => {
    const dir = await makeTempDir("metric-propose-leak-")
    const runDir = join(dir, "run-leaked")
    await mkdir(runDir, { recursive: true })
    const plan = makeV2Plan()
    await writeFile(join(runDir, "plan.side0.json"), JSON.stringify(plan))
    await writeFile(join(runDir, "summary.json"), JSON.stringify({ games: 1, wins: 1, losses: 0, draws: 0 }))
    await writeFile(join(runDir, "plan_eval_summary.json"), "{}")

    let called = false
    await expect(
      runPlanMetricProposeCli(["--run-dir", runDir, "--out", join(dir, "out.json")], {
        chat: async () => {
          called = true
          throw new Error("should not reach LLM")
        },
      }),
    ).rejects.toThrow(/engine-only hygiene check failed/)
    expect(called).toBe(false)
  })
})
