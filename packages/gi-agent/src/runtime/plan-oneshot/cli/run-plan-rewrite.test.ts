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

import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { loadPortfolioWithValidation } from "../portfolio.js"
import { computePlanId } from "../validate.js"
import {
  parseRewriteArgs,
  runPortfolioRewrite,
  validateRewritePayload,
} from "./run-plan-rewrite.js"

const D2_CODE = "APBA3yAOAABw4JcOCeBw9MIPDEAg9cgPDFCA9skPDIGQCs0QDKHQC9kQDbGQDtsQDeAA"
const D0_CODE = "BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB"

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeMinimalPlan(opts: {
  deckCode: string
  opponent: { kind: "unknown_deck" } | { kind: "known_deck"; deckCode: string }
  skillType: "elemental_skill" | "normal_attack"
  charDefId: number
  reason: string
}) {
  const plan: Record<string, unknown> = {
    version: "GamePlanV1",
    planId: "placeholder",
    parentPlanId: null,
    createdAt: "2026-12-03T00:00:00.000Z",
    author: "test",
    context: {
      deckCode: opts.deckCode,
      opponent: opts.opponent,
      gameVersion: "v4.0.0",
    },
    predictions: {
      winRateEstimate: 0.5,
      expectedRounds: 6,
      confidence: 0.5,
      keyThreats: ["aggro"],
    },
    opening: {
      chooseActive: [{ characterDefId: opts.charDefId, reason: "opening lead" }],
      mulligan: [],
      reroll: [],
    },
    phases: [],
    rules: [
      {
        priority: 10,
        when: [{ field: "dice.total", op: ">=", value: 3 }],
        then: { action_case: "useSkill", skill_type: opts.skillType },
        reason: opts.reason,
      },
    ],
    fallback: { policy: "conservative" },
  }
  plan.planId = computePlanId(plan as never)
  return plan
}

describe("parseRewriteArgs", () => {
  it("parses valid required and optional flags", () => {
    const parsed = parseRewriteArgs([
      "--portfolio", "p.json",
      "--run-dir", "b0,b1",
      "--out", "outDir",
      "--tag", "r0",
      "--turns", "6",
      "--single-concurrency", "2",
      "--model", "deepseek-flash",
      "--max-tokens", "65536",
      "--thinking-effort", "max",
      "--stream",
      "--game-version", "v4.0.0",
    ])
    expect(parsed.portfolio).toBe("p.json")
    expect(parsed.runDirs).toEqual(["b0", "b1"])
    expect(parsed.out).toBe("outDir")
    expect(parsed.tag).toBe("r0")
    expect(parsed.turns).toBe(6)
    expect(parsed.singleConcurrency).toBe(2)
    expect(parsed.stream).toBe(true)
    expect(parsed.thinking).toBe(true)
    expect(parsed.gameVersion).toBe("v4.0.0")
  })

  it("rejects unknown flags fail-fast", () => {
    expect(() =>
      parseRewriteArgs(["--portfolio", "p.json", "--run-dir", "b0", "--out", "o", "--bogus", "1"]),
    ).toThrow(/unknown flag/)
  }, 30000)
})

describe("validateRewritePayload", () => {
  it("rejects missing counterfactualDiagnosis or short architectureSummary", () => {
    const res = validateRewritePayload(
      {
        version: "RewritePlanResultV1",
        targetLayer: "general",
        architectureSummary: "too short",
        counterfactualDiagnosis: [],
        revisedPlan: {},
      },
      "general",
    )
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.issues.some((x) => x.includes("architectureSummary"))).toBe(true)
      expect(res.issues.some((x) => x.includes("counterfactualDiagnosis"))).toBe(true)
    }
  })

  it("accepts valid RewritePlanResultV1", () => {
    const item = {
      evidenceRef: "vs-0/game-0001 seq10",
      observedAction: "declared end via fallback with 3 cryo dice",
      counterfactualAction: "play 332004 draw 2 then skill 11042",
      expectedMechanismShift: "gains +2 cards and frostblade aura turn 1",
      structuralChange: "add opening mulligan keep 332004 and lower global rule 20",
    }
    const res = validateRewritePayload(
      {
        version: "RewritePlanResultV1",
        targetLayer: "general",
        basePlanId: "abc",
        architectureSummary: "Redesigned Chongyun frostblade opening and early ramp priority.",
        counterfactualDiagnosis: [item, { ...item, evidenceRef: "vs-0/game-0002 seq14" }],
        revisedPlan: { version: "GamePlanV1" },
      },
      "general",
    )
    expect(res.ok).toBe(true)
  }, 30000)
})

describe("runPortfolioRewrite", () => {
  it("runs general -> single:0 rewrite end-to-end with mock responder and lands valid portfolio", async () => {
    const root = mkdtempSync(join(tmpdir(), "gi-rewrite-test-"))
    tempDirs.push(root)

    const portInDir = join(root, "in-port")
    const plansInDir = join(portInDir, "plans")
    const battleDir = join(root, "battle-vs-0")
    const outDir = join(root, "out-port")
    await mkdir(plansInDir, { recursive: true })
    await mkdir(join(battleDir, "game-0001"), { recursive: true })

    const baseGeneral = makeMinimalPlan({
      deckCode: D2_CODE,
      opponent: { kind: "unknown_deck" },
      skillType: "elemental_skill",
      charDefId: 1104,
      reason: "old general Chongyun skill",
    })
    const baseSingle0 = makeMinimalPlan({
      deckCode: D2_CODE,
      opponent: { kind: "known_deck", deckCode: D0_CODE },
      skillType: "normal_attack",
      charDefId: 1107,
      reason: "old single0 Shenhe skill",
    })
    await writeFile(join(plansInDir, "general.base.json"), JSON.stringify(baseGeneral, null, 2), "utf-8")
    await writeFile(join(plansInDir, "single.0.base.json"), JSON.stringify(baseSingle0, null, 2), "utf-8")
    const manifestPath = join(portInDir, "portfolio.base.json")
    await writeFile(
      manifestPath,
      JSON.stringify({
        version: "PlanPortfolioV1",
        generalPlan: "plans/general.base.json",
        singles: [{ opponentDeckCode: D0_CODE, label: "0", planRef: "plans/single.0.base.json" }],
      }, null, 2),
      "utf-8",
    )

    await writeFile(join(battleDir, "plan.side0.json"), JSON.stringify(baseGeneral, null, 2), "utf-8")
    await writeFile(
      join(battleDir, "summary.json"),
      JSON.stringify({
        games: 2,
        wins: 0,
        losses: 2,
        draws: 0,
        winRate: 0,
        avgRounds: 5.5,
        avgCoverage: 0.75,
        fallbackRate: 0.25,
        perRuleHits: { "general:global:10": 4 },
        perRuleThenMiss: {},
        perRuleThenMissAvailability: {},
        perRuleThenMissPreviewFiltered: {},
        perGame: [{ gameDir: "game-0001", seed: 1, planSide: 0, winner: 1 }],
      }, null, 2),
      "utf-8",
    )
    await writeFile(
      join(battleDir, "game-0001", "plan_trace.json"),
      JSON.stringify({
        side: 0,
        gameVersion: "v4.0.0",
        deckCodes: [D2_CODE, D0_CODE],
        entries: [],
      }, null, 2),
      "utf-8",
    )

    const diag = [
      {
        evidenceRef: "battle-vs-0/game-0001 seq1",
        observedAction: "Chongyun cast skill before Raiden energy setup",
        counterfactualAction: "Lead Raiden 1407 skill 14072 to set Eye of Stormy Judgment",
        expectedMechanismShift: "boosts burst damage and charges cryo burst",
        structuralChange: "switch chooseActive to 1407 and add 14072 rule",
      },
      {
        evidenceRef: "battle-vs-0/game-0001 fallback",
        observedAction: "ended turn with 2 dice unspent",
        counterfactualAction: "play 332004 Strategize before declaring end",
        expectedMechanismShift: "draws +2 cards instead of forfeiting dice",
        structuralChange: "add tail playCard 332004 rule",
      },
    ]

    const mockResponder = async (messages: Array<{ role: string; content: string }>) => {
      const firstUser = messages.find((m) => m.role === "user")?.content ?? ""
      if (messages.length > 2) {
        const lastUser = messages[messages.length - 1]?.content ?? ""
        throw new Error(`unexpected retry feedback: ${lastUser}`)
      }
      if (firstUser.includes("# Target layer: general")) {
        const rewrittenGeneral = makeMinimalPlan({
          deckCode: D2_CODE,
          opponent: { kind: "unknown_deck" },
          skillType: "elemental_skill",
          charDefId: 1407,
          reason: "clean-sheet Raiden E lead for team burst acceleration",
        })
        return {
          reasoningContent: "If game-0001 led Raiden 1407 instead of Chongyun 1104, Eye applies electro.",
          content: JSON.stringify({
            action: "final",
            result: {
              version: "RewritePlanResultV1",
              targetLayer: "general",
              basePlanId: baseGeneral.planId,
              counterfactualDiagnosis: diag,
              architectureSummary: "Clean-sheet Raiden E opening pivoting into Shenhe/Chongyun superconduct and cryo infusion.",
              revisedPlan: rewrittenGeneral,
              predictions: { winRateEstimate: 0.6, expectedRounds: 5.5, confidence: 0.6, keyThreats: ["water burst"] },
            },
          }),
          usage: { prompt_tokens: 100, completion_tokens: 80 },
        }
      }
      const rewrittenSingle0 = makeMinimalPlan({
        deckCode: D2_CODE,
        opponent: { kind: "known_deck", deckCode: D0_CODE },
        skillType: "elemental_skill",
        charDefId: 1107,
        reason: "counter-rush Hydro mimic opener with Shenhe quill amplification",
      })
      return {
        reasoningContent: "Against single:0 Hydro deck, Shenhe 1107 quill burst punishes slow setup.",
        content: JSON.stringify({
          action: "final",
          result: {
            version: "RewritePlanResultV1",
            targetLayer: "single:0",
            basePlanId: baseSingle0.planId,
            counterfactualDiagnosis: diag,
            architectureSummary: "Single:0 targets fast cryo bursts complementing rewritten Raiden General.",
            revisedPlan: rewrittenSingle0,
            predictions: { winRateEstimate: 0.62, expectedRounds: 5.2, confidence: 0.6, keyThreats: ["Oceanid burst"] },
          },
        }),
        usage: { prompt_tokens: 90, completion_tokens: 70 },
      }
    }

    const args = parseRewriteArgs([
      "--portfolio", manifestPath,
      "--run-dir", battleDir,
      "--out", outDir,
      "--tag", "r0",
      "--turns", "4",
      "--single-concurrency", "1",
    ])
    const summary = await runPortfolioRewrite(args, { responder: mockResponder })
    expect(summary.layers).toHaveLength(2)
    expect(summary.layers[0]!.layer).toBe("general")
    expect(summary.layers[0]!.newPlanId).not.toBe(baseGeneral.planId)
    expect(summary.layers[1]!.layer).toBe("single:0")

    const genPrompt = readFileSync(join(outDir, "rewrite.general.prompt.txt"), "utf-8")
    expect(genPrompt).toContain("# Battle stats (authoritative; engine-only)")
    expect(genPrompt).toContain("Characters:")

    const singlePrompt = readFileSync(join(outDir, "rewrite.single.0.prompt.txt"), "utf-8")
    expect(singlePrompt).toContain("# Newly rewritten General plan")
    expect(singlePrompt).toContain(summary.layers[0]!.newPlanId)

    const reasoningText = readFileSync(join(outDir, "rewrite.general.reasoning.jsonl"), "utf-8")
    expect(reasoningText).toContain("Raiden 1407")

    const validated = await loadPortfolioWithValidation(join(outDir, "portfolio.r0.json"))
    expect(validated.portfolio.general.planId).toBe(summary.layers[0]!.newPlanId)
    expect(validated.portfolio.general.parentPlanId).toBe(baseGeneral.planId)
  }, 30000)
})
