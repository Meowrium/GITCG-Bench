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

import { describe, expect, it } from "vitest"
import type { GamePlanV1 } from "../game-plan-v1.js"
import { applyPlanPatch, type PatchPlanTarget } from "../plan-patch.js"
import { P1Attribution, type P1Ref } from "./reflect-attribution.js"

const r = (priority: number) => ({ priority, when: [{ field: "round", op: ">=" as const, value: 2 }], then: { action_case: "useSkill" as const }, reason: "old" })
const plan: GamePlanV1 = {
  version: "GamePlanV1", planId: "initial", createdAt: "test", parentPlanId: null, author: "manual",
  context: { gameVersion: "v4.0.0", deckCode: "own", opponent: { kind: "unknown_deck" } },
  predictions: { winRateEstimate: 0.5, confidence: 0.5, expectedRounds: 6, keyThreats: [] },
  rules: [r(20), r(10)], phases: [], opening: { chooseActive: [], mulligan: [], reroll: [] }, fallback: { policy: "conservative" },
}
const base: PatchPlanTarget = { general: plan, singles: ["A", "2"].map(label => ({ label, plan: { ...plan, context: { ...plan.context, opponent: { kind: "known_deck", deckCode: label } } } })) }
const g = "general:global:20", s = "single:A:global:20", w = "single:A:global:10"
function ref(id: string, opp: number, key: string, win = false): P1Ref {
  return { evidenceId: id, gameId: `game-${opp}${id}`, gameRound: 2, seq: 7, opponentKey: `deck:${opp}`, layer: key.split(":global")[0], ruleKey: key, observations: win ? ["action", "rule-hit"] : ["action", "constraint-thenmiss"], outcome: win ? "win" : "loss" }
}
const a = ref("ev-a", 1, s), b = ref("ev-b", 1, g), c = ref("ev-c", 2, g), win = ref("ev-win", 1, w, true)
const refs = [a, b, c, win]
const hypothesis = (r: P1Ref) => ({ evidence_id: r.evidenceId, game_id: r.gameId, game_round: r.gameRound, seq: r.seq, observation: "constraint-thenmiss", cause: "threshold_bias" })
const diagnosis = (rows = refs) => ({ action: "diagnose", decision: "revise", hypotheses: rows.filter(x => x.outcome !== "win").map(hypothesis), protected_rules: rows.filter(x => x.outcome === "win").map(x => ({ evidence_id: x.evidenceId, rule_key: x.ruleKey })) })
const patch = (target = s, ids = [a.evidenceId]) => ({ action: "patch", predictionPostmortem: "harder than expected", ops: [
  { op: "revise", ruleRef: target, when: [{ field: "round", op: ">=", value: 1 }], reason: "test earlier responses", falsifiableClaim: "Less fallback", annotation: { layer: target.split(":global")[0], evidence_ids: ids, intent: "less hesitation", side_effects: "cost sooner" } },
] })
function diagnosed(rows = refs) {
  const state = new P1Attribution(rows, base)
  expect(state.diagnose(diagnosis(rows))).toEqual({ ok: true, issues: [] })
  return state
}

export function registerAttributionCases() {
  describe("reflect-improvement P1 attribution protocol", () => {
    it("requires an authenticated citation, game/view coordinates, observed pressure and known cause", () => {
      const state = new P1Attribution(refs, base)
      expect(state.preparePatch(patch()).ok).toBe(false)
      for (const forgery of [{ evidence_id: "ev-fake" }, { game_id: "different" }, { game_round: 3 }, { seq: 10 }, { observation: "friendly-loss" }, { observation: "action" }, { cause: "proven_loss" }, { plan: plan }]) {
        const d = diagnosis()
        expect(state.diagnose({ ...d, hypotheses: [{ ...hypothesis(a), ...forgery }] }).ok).toBe(false)
      }
      for (const kind of ["availability-thenmiss", "preview-filtered-thenmiss"]) {
        const available = { ...a, observations: [kind] }
        expect(new P1Attribution([available], base).diagnose({ ...diagnosis([available]), hypotheses: [{ ...hypothesis(available), observation: kind }] }).ok).toBe(false)
      }
      expect(state.phase).toBe("diagnose")
      expect(state.checkFinal({ action: "final" }).ok).toBe(false)
    })
    it("refuses omitted, stale, duplicate or forged winning protections and tree smuggling in diagnosis", () => {
      const d = diagnosis()
      const state = new P1Attribution(refs, base)
      for (const change of [{ protected_rules: [] }, { protected_rules: [{ rule_key: s, evidence_id: a.evidenceId }] }, { protected_rules: [{ rule_key: s, evidence_id: win.evidenceId }] }, { protected_rules: [...d.protected_rules, ...d.protected_rules] }, { hypotheses: [hypothesis(a), hypothesis(a)] }, { ops: [] }, { action: "draft" }]) {
        expect(state.diagnose({ ...d, ...change }).ok).toBe(false)
      }
      expect(state.diagnose(d).ok).toBe(true)
      expect(state.diagnose(d).ok).toBe(false)
    })
    it("allows keep only with checked grounds, preserves protection, and rejects extras even in final metadata", () => {
      const state = new P1Attribution(refs, base)
      const cmd = { ...diagnosis(), decision: "keep", hypotheses: [] }
      expect(state.diagnose(cmd).ok).toBe(false)
      expect(state.diagnose({ ...cmd, keep_reason: "No actionable loss", protected_rules: [] }).ok).toBe(false)
      expect(state.diagnose({ ...cmd, keep_reason: "Do not disturb the winning sequence" }).ok).toBe(true)
      expect(state.preparePatch(patch()).ok).toBe(false)
      expect(state.checkFinal({ action: "final", result: { predictionPostmortem: "own estimate was high", ruleVerdicts: [] } }).ok).toBe(true)
      for (const bypass of [{ plan }, { result: { revisedPlan: plan } }, { result: { predictionPostmortem: { revisedPlan: plan } } }, { result: { ruleVerdicts: [{ ...plan }] } }]) {
        expect(state.checkFinal({ action: "final", ...bypass }).ok).toBe(false)
      }
    })
    it("requires exact per-op citations, one scope and target, and independent opponents for general", () => {
      const state = diagnosed()
      expect(state.preparePatch(patch(g, [b.evidenceId])).ok).toBe(false)
      expect(state.preparePatch(patch(g, [a.evidenceId, c.evidenceId])).ok).toBe(false)
      expect(state.preparePatch(patch(g, [b.evidenceId, c.evidenceId])).ok).toBe(true)
      expect(state.preparePatch(patch(s, [b.evidenceId])).ok).toBe(false)
      expect(state.preparePatch(patch("single:2:global:20", [a.evidenceId])).ok).toBe(false)
      expect(state.preparePatch(patch(s, [a.evidenceId, a.evidenceId])).ok).toBe(false)
      expect(state.preparePatch(patch(s, ["ev-not-cited"])).ok).toBe(false)
      expect(state.preparePatch(patch(s, [a.evidenceId])).ok).toBe(true)
      const op = patch().ops[0]!
      for (const spoof of [{ op: "add" }, { op: "set_fallback" }, { annotation: null }, { annotation: { ...op.annotation, intent: "" } }, { annotation: { ...op.annotation, side_effects: [] } }, { annotation: { ...op.annotation, layer: "general" } }, { ruleRef: "single:A:global:020" }]) expect(state.preparePatch({ ops: [{ ...op, ...spoof }] }).ok).toBe(false)
      expect(state.preparePatch({ ops: [op, op] }).ok).toBe(false)
      expect(state.preparePatch({ ...patch(), predictions: {} }).ok).toBe(false)
      expect(state.preparePatch({ ...patch(), atomicSet: {} }).ok).toBe(false)
      expect(state.preparePatch({ ...patch(), ops: [{ ...op, when: r(20).when }] }).ok).toBe(false)
    })
    it("won't use two generations of one opponent to justify a general change", () => {
      const d = ref("ev-newer-generation", 1, g)
      const state = diagnosed([b, d])
      expect(state.preparePatch(patch(g, [b.evidenceId, d.evidenceId])).ok).toBe(false)
    })
    it("binds an unspecified rule on a numbered match to the correct deck and rejects ambiguous general-to-alias routing", () => {
      const fallback: P1Ref = { ...c, ruleKey: null, layer: "general", observations: ["fallback"], evidenceId: "ev-fallback" }
      const make = (opponentKey: string) => {
        const state = new P1Attribution([{ ...fallback, opponentKey }], base)
        expect(state.diagnose({ ...diagnosis([]), hypotheses: [{ ...hypothesis(fallback), observation: "fallback" }] }).ok).toBe(true)
        return state
      }
      expect(make("deck:2").preparePatch(patch("single:2:global:20", [fallback.evidenceId])).ok).toBe(true)
      expect(make("deck:1").preparePatch(patch("single:2:global:20", [fallback.evidenceId])).ok).toBe(false)
      expect(make("deck:1").preparePatch(patch(s, [fallback.evidenceId])).ok).toBe(false)
    })
    it("cannot modify winning rule or an earlier rule in any route, even if arrays were unsorted", () => {
      const winGeneral = ref("ev-g-win", 1, "general:global:10", true)
      const state = diagnosed([...refs, winGeneral])
      expect(state.preparePatch(patch(w)).ok).toBe(false)
      // Single always executes before general, independent of numeric priority.
      const blocked = state.preparePatch(patch(s, [a.evidenceId]))
      expect(blocked.ok ? "unexpectedly accepted" : blocked.issues.join(" ")).toContain("possible shadow")
      // General #20 is *after* protected #10 and after all singles.
      expect(state.preparePatch(patch(g, [b.evidenceId, c.evidenceId])).ok).toBe(true)
    })
    it("checks finalized contents before commit, not just cited layer names or a preview", () => {
      const state = diagnosed()
      const original = JSON.stringify(base)
      const p = state.preparePatch(patch())
      expect(p.ok).toBe(true)
      if (!p.ok) throw Error(p.issues.join("; "))
      expect(p.patch.ops).toHaveLength(1)
      expect(p.patch.ops[0]).not.toHaveProperty("annotation")
      expect(() => state.markApplied()).toThrow()
      const result = applyPlanPatch(base, p.patch, { preserveRawFields: true })
      if (!result.ok) throw Error(result.errors.join("; "))
      expect(JSON.stringify(base)).toBe(original)
      const next = result.portfolio
      for (const mutate of [
        (q: PatchPlanTarget) => { q.general.rules[0]!.then = { action_case: "declareEnd" } },
        (q: PatchPlanTarget) => { q.singles[1]!.plan.rules.reverse() },
        (q: PatchPlanTarget) => { q.singles[0]!.plan.fallback.policy = "declare_end" },
        (q: PatchPlanTarget) => { q.singles[0]!.plan.phases.push({ phaseId: "bypass", when: [], rules: [r(-1)] }) },
        (q: PatchPlanTarget) => { q.singles[0]!.plan.rules[1]!.reason = "changed protected" },
      ]) {
        const leaked = structuredClone(next)
        mutate(leaked)
        expect(state.checkCandidate(leaked).ok).toBe(false)
        expect(() => state.markApplied()).toThrow()
      }
      expect(state.checkFinal({ action: "final" }).ok).toBe(false)
      expect(state.checkCandidate(next).ok).toBe(true)
      expect(state.checkFinal({ action: "final" }).ok).toBe(false)
      state.markApplied()
      expect(state.checkFinal({ action: "final" }).ok).toBe(true)
      expect(state.preparePatch(patch()).ok).toBe(false)
    })
  })
}
