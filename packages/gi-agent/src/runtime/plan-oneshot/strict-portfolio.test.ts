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

import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { loadPortfolioWithValidation, validateStrictPlan, validateStrictPortfolio } from "./portfolio.js"

// Deck 0 of the v4.0 fixture: Oceanid, Fischl, Agent. No games or remote assets.
const deckCode = "BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB"
const opponent = "AnDgyQkMApCw24gOCJCA6Z0OCaDQ6rMOC9Aw9rgPC9CA/rsQCyGwC7wQC7HAD8cQDPAA"
const context = { gameVersion: "v4.0.0", deckCode }
const rule = { priority: 1.5, when: [{ field: "self.active.satied", op: "==", value: false }], then: { action_case: "useSkill", skill_def_id: 22014, skill_type: "burst" }, reason: "conditional burst" }
const plan = {
  version: "GamePlanV1", planId: "candidate", parentPlanId: null, author: "manual", createdAt: "2026-11-25",
  context: { ...context, opponent: { kind: "unknown_deck" } },
  predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: [] },
  opening: { chooseActive: [], mulligan: [], reroll: [] }, phases: [], rules: [rule], fallback: { policy: "conservative" },
}
const paths = (raw: unknown, ctx = context) => validateStrictPlan(raw, ctx).issues.map(i => i.path)

describe("reflect-improvement P0 strict raw portfolio validation", () => {
  it("accepts satied, fractional priorities, matching field references and conditional rules that need not fire", () => {
    const result = validateStrictPlan({ ...plan, rules: [rule,
      { ...rule, priority: 2 },
      { ...rule, priority: 3, when: [{ field: "dice.total", op: ">=", value: "$hand.count" }] },
    ] }, context)
    expect(result.issues).toEqual([])
    expect(result.warnings.some(i => i.path === "rules[1]")).toBe(true)
  })
  it.each([
    ["satiated", { field: "self.active.satiated", op: "==", value: false }, "field"],
    ["status id used as hand card", { field: "hand.hasCard.303300", op: "==", value: true }, "field"],
    ["boolean vs number", { field: "self.active.satied", op: "==", value: 1 }, "value"],
    ["boolean ordering", { field: "self.firstMoverThisRound", op: ">", value: false }, "op"],
    ["numeric string", { field: "dice.total", op: ">=", value: "3" }, "value"],
    ["wrong reference type", { field: "dice.total", op: "==", value: "$opponent.active.alive" }, "value"],
    ["unknown reference", { field: "round", op: "==", value: "$bad.path" }, "value"],
    ["invalid reference character", { field: "round", op: "==", value: "$self.characters.99999.energy" }, "value"],
    ["operator", { field: "round", op: "contains", value: 2 }, "op"],
  ])("returns the raw anyOf path for %s", (_name, atom, key) => {
    expect(paths({ ...plan, rules: [{ ...rule, when: [{ anyOf: [atom] }] }] })).toContain(`rules[0].when[0].anyOf[0].${key}`)
  })
  it.each([
    [{ action_case: "useSkill", skill_def_id: 999999 }, "skill_def_id"],
    [{ action_case: "useSkill", skill_def_id: 14032 }, "skill_def_id"], // Keqing's real skill, wrong deck
    [{ action_case: "useSkill", skill_def_id: 22014, skill_type: "normal_attack" }, "skill_type"],
    [{ action_case: "playCard", card_def_id: 999999 }, "card_def_id"],
    [{ action_case: "playCard", card_def_id: 114031 }, "card_def_id"], // real generated card, outside strict own-deck contract
    [{ action_case: "playCard", card_def_id: "322008" }, "card_def_id"],
    [{ action_case: "switchActive", target: 1403 }, "target"],
    [{ action_case: "switchActive", target: "opponent.active" }, "target"],
    [{ action_case: "declareEnd", target: 2201 }, "target"],
    [{ action_case: "elementalTuning", discard: { prefer: [999999] } }, "discard.prefer[0]"],
    [{ action_case: "declareEnd", discard: {} }, "discard"],
    [{ action_case: "useSkill", skill_defid: 22014 }, "skill_defid"],
  ])("rejects invalid action %j at its specific parameter", (then, key) => {
    expect(paths({ ...plan, rules: [{ ...rule, then }] })).toContain(`rules[0].then.${key}`)
  })
  it("rejects structure, mismatched declarations, duplicate priority and unknown keys without modification", () => {
    expect(paths({ ...plan, context: { ...plan.context, gameVersion: undefined } })).toContain("context.gameVersion")
    expect(paths({ ...plan, context: { ...plan.context, gameVersion: "v6.3.0" } })).toContain("context.gameVersion")
    expect(paths(plan, { ...context, gameVersion: "v6.3.0" })).toContain("context.gameVersion")
    expect(paths(plan, { ...context, deckCode: opponent })).toContain("context.deckCode")
    expect(paths({ ...plan, phases: undefined })).toContain("phases")
    expect(paths({ ...plan, opening: { mulligan: [], reroll: [] } })).toContain("opening.chooseActive")
    expect(paths({ ...plan, rules: rule })).toContain("rules")
    expect(paths({ ...plan, rules: [rule, rule] })).toContain("rules[1].priority")
    expect(paths({ ...plan, rules: [{ ...rule, whne: [] }] })).toContain("rules[0].whne")
    expect(paths({ ...plan, predictions: { ...plan.predictions, confidence: "0.5" } })).toContain("predictions.confidence")
  })
  it("validates nested chance conditions and malformed optional structures without coercion", () => {
    expect(paths({ ...plan, chance: { kind: "chance", id: "roll" } })).toContain("chance.branches")
    const leaf = { kind: "leaf", id: "x", leaf: { source: "llmPrior", prior: 0 } }
    const chance = { kind: "chance", id: "roll", event: { kind: "roundFirstMover", model: "fair", version: 1 }, branches: [
      { id: "first", when: [{ field: "self.active.satied", op: "==", value: 1 }], probability: 0.5, continuation: leaf },
      { id: "rest", probability: 0.5, continuation: leaf },
    ] }
    expect(paths({ ...plan, chance })).toContain("chance.branches[0].when[0].value")
    expect(paths({ ...plan, selectCard: [{ choose: null, reason: "choice" }] })).toContain("selectCard[0].choose")
  })
  it("reloads the mother and the single on every call, with layer paths; legacy loader still normalizes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "strict-portfolio-"))
    const file = (name: string, value: unknown) => writeFile(join(dir, name), JSON.stringify(value))
    const manifest = { version: "PlanPortfolioV1", generalPlan: "g.json", singles: [{ opponentDeckCode: opponent, label: "opp", planRef: "s.json" }] }
    const single = { ...plan, planId: "s", context: { ...context, opponent: { kind: "known_deck", deckCode: opponent } } }
    const path = join(dir, "portfolio.json")
    const invalid = { ...rule, then: { action_case: "playCard", card_def_id: "322008" } }
    try {
      await file("portfolio.json", manifest)
      await file("g.json", { ...plan, rules: [invalid] })
      await file("s.json", { ...single, rules: [invalid] })
      await expect(loadPortfolioWithValidation(path)).resolves.toHaveProperty("portfolio.singles.0.planId", "s")
      await expect(validateStrictPortfolio(path, context)).rejects.toThrow(/general\.rules\[0\]\.then\.card_def_id[\s\S]*singles\[0\]\.rules\[0\]\.then\.card_def_id/)
      await file("g.json", plan)
      await expect(validateStrictPortfolio(path, context)).rejects.toThrow("singles[0].rules[0].then.card_def_id")
      await file("s.json", single)
      await expect(validateStrictPortfolio(path, context)).resolves.toHaveProperty("portfolio.general.planId", "candidate")
      await file("portfolio.json", { ...manifest, generalPlan: "../external.json" })
      await expect(validateStrictPortfolio(path, context)).rejects.toThrow("generalPlan:")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
