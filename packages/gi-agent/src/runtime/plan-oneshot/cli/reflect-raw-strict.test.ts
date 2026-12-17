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

import { afterEach, describe, expect, it } from "vitest"
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import type { GamePlanV1 } from "../game-plan-v1.js"
import { applyPlanPatch, parsePlanPatchCommand } from "../plan-patch.js"
import { ReflectRawStrict, strictReflectFlags } from "./reflect-raw-strict.js"
import { runAgentLoop } from "./agent-loop.js"

const deckCode = "BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB"
const gameVersion = "v4.0.0"
const character = DEFAULT_ASSETS_MANAGER.decode(deckCode).characters[0]!
const plan: GamePlanV1 = {
  version: "GamePlanV1", planId: "example", parentPlanId: null, createdAt: "2026-11-06T00:00:00Z", author: "manual",
  context: { deckCode, gameVersion, opponent: { kind: "unknown_deck" } },
  predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: ["one"] },
  opening: { chooseActive: [{ characterDefId: character, reason: "open" }], mulligan: [], reroll: [] },
  phases: [], rules: [{ priority: 1, then: { action_case: "declareEnd" }, reason: "end" }], fallback: { policy: "conservative" },
}
const invalidPlan = { ...plan, opening: { ...plan.opening, chooseActive: [{ characterDefId: String(character), reason: "open" }] } }
let dir: string
const json = async (file: string) => JSON.parse(await readFile(join(dir, file), "utf8"))
afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true }) })

describe("reflect-improvement P0 strict raw portfolio reflection", () => {
  it("requires explicit opt-in on the supported path", () => {
    expect(strictReflectFlags([], undefined, false, "oracle")).toEqual({ reflectStrictValidation: false, reflectRepairOnce: false })
    for (const argv of [["--reflect-strict-validation"], ["--reflect-strict-validation", "on"], ["--reflect-repair-once", "on"]]) {
      expect(() => strictReflectFlags(argv, undefined, false, "oracle")).toThrow()
    }
  })
  it("preserves raw layered patch values before legacy normalization and records the offending layer", async () => {
    dir = await mkdtemp(join(tmpdir(), "raw-strict-"))
    const cmd = { ops: [{ op: "revise_opening", layer: "single:A", section: "chooseActive", entries: invalidPlan.opening.chooseActive, reason: "replace" }] }
    const parsed = parsePlanPatchCommand(cmd)
    if (!parsed.ok) throw new Error(parsed.errors.join("; "))
    const single: GamePlanV1 = { ...plan, context: { ...plan.context, opponent: { kind: "known_deck", deckCode } } }
    const base = { general: plan, singles: [{ label: "A", plan: single }] }
    const applied = applyPlanPatch(base, parsed.cmd, { preserveRawFields: true })
    const legacy = applyPlanPatch(base, parsed.cmd)
    if (!applied.ok || !legacy.ok) throw new Error("merge failed")
    expect(legacy.portfolio.singles[0]!.plan.opening.chooseActive[0]!.characterDefId).toBe(character)
    const gate = new ReflectRawStrict(dir, { deckCode, gameVersion })
    const strict = await gate.check("patch", cmd, { general: plan, singles: applied.portfolio.singles.map(s => ({ ...s, opponentDeckCode: deckCode })) })
    expect(strict?.issues.join("\n")).toMatch(/single:A opening\.chooseActive\[0\]\.characterDefId/)
    expect(await json("strict-candidate-1/single.0.json")).toMatchObject({ opening: invalidPlan.opening })
    expect(await json("strict-candidate-1/portfolio.json")).toMatchObject({ singles: [{ label: "A", planRef: "single.0.json" }] })
    expect(await json("strict-candidate-1/submission.json")).toEqual(cmd)
    expect(await readdir(dir)).not.toContain("portfolio.json")
  })

  for (const [name, repairOnce, replacement, expected] of [
    ["no configured repair", false, undefined, "failed"],
    ["one corrected final", true, JSON.stringify({ action: "final", result: { revisedPlan: plan } }), "final"],
    ["second invalid final", true, JSON.stringify({ action: "final", result: { revisedPlan: invalidPlan } }), "failed"],
    ["no bare final instead of full correction", true, JSON.stringify({ action: "final" }), "failed"],
    ["no command substitution", true, JSON.stringify({ action: "request_modules", requests: [] }), "failed"],
    ["no truncated repair salvage", true, '{"action":"final"', "failed"],
  ] as const) {
    it(name, async () => {
      dir = await mkdtemp(join(tmpdir(), "raw-loop-"))
      const gate = new ReflectRawStrict(dir, { deckCode, gameVersion })
      const script = [JSON.stringify({ action: "draft", result: { revisedPlan: plan } }), JSON.stringify({ action: "final", result: { revisedPlan: invalidPlan } }), replacement]
      const requests: string[] = []
      const outcome = await runAgentLoop({
        label: "reflect", system: "s", initialUser: "u", maxTurns: 2, moduleBudget: 0, perTurnModuleLimit: 0,
        llm: { temperature: 0, maxTokens: 50, thinking: false, stream: false },
        strictCandidate: { repairOnce, claimRepair: () => gate.claimRepair() },
        resolveModules: async () => [],
        responder: async messages => {
          const content = script[requests.length]
          requests.push(messages.at(-1)!.content)
          if (!content) throw new Error("unexpected extra request")
          return { content }
        },
        applyPatch: async () => ({ ok: true, issues: [] }),
        check: async (action, data) => (await gate.check(action, data, { general: (data as { revisedPlan?: unknown } | null)?.revisedPlan ?? plan, singles: [] })) ?? { ok: true, issues: [], result: data },
      })
      await gate.finish(outcome.status === "final", outcome.stats.error)
      expect(outcome.status).toBe(expected)
      expect(requests).toHaveLength(repairOnce ? 3 : 2)
      if (repairOnce) expect(requests[2]).toContain("characterDefId")
      expect(await json("reflect.strict.json")).toMatchObject({ repairCalls: repairOnce ? 1 : 0, firstPass: false, status: expected === "final" ? "repaired" : "invalid" })
      if (expected === "failed") expect(outcome.result).toBeUndefined()
    }, 30_000)
  }

  it("strict 候选优先给结构错位诊断（plan 形状键在 depth 0），准入不放宽", async () => {
    // 回归：strict 路径原先先报 `unexpected final command keys: intents`，模型拿不到
    // 「把计划挪进 .result」这条可执行提示；两处都是拒收（salvageAllowed=false），
    // 因此只调换提示优先级、不改变准入。
    dir = await mkdtemp(join(tmpdir(), "raw-placement-"))
    const gate = new ReflectRawStrict(dir, { deckCode, gameVersion })
    const outcome = await runAgentLoop({
      label: "reflect", system: "s", initialUser: "u", maxTurns: 1, moduleBudget: 0, perTurnModuleLimit: 0,
      llm: { temperature: 0, maxTokens: 50, thinking: false, stream: false },
      strictCandidate: { repairOnce: false, claimRepair: () => gate.claimRepair() },
      resolveModules: async () => [],
      responder: async () => ({ content: JSON.stringify({ action: "final", intents: [{ id: "setup", entry_priority: 1, rules: [] }], rules: [] }) }),
      applyPatch: async () => ({ ok: true, issues: [] }),
      check: async (_action, data) => ({ ok: true, issues: [], result: data }),
    })
    expect(outcome.status).toBe("failed")
    expect(String(outcome.stats.error)).toContain("structure mismatch")
    expect(String(outcome.stats.error)).toContain("plan-placement error, not a zero-rule plan")
    expect(String(outcome.stats.error)).not.toContain("unexpected final command keys")
  }, 30_000)
})
