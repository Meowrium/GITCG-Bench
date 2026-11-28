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

import type { P1Ref } from "./reflect-coherent.js"
export type { P1Ref } from "./reflect-coherent.js"
import type { GamePlanV1 } from "../game-plan-v1.js"
import { applyPlanPatch, parsePlanPatchCommand, type PatchPlanTarget, type PlanPatchCommand } from "../plan-patch.js"
import { combinedChain, type ChainLayerSpec } from "../rule-chain.js"
import { collectRuleKeys, formatRuleKey, parseRuleKey } from "../rule-key.js"
import { stableStringify } from "../validate.js"

type Check = { ok: true; issues: [] } | { ok: false; issues: string[] }
type Prepared = { ok: true; patch: PlanPatchCommand } | { ok: false; issues: string[] }
const good = (): Check => ({ ok: true, issues: [] })
const bad = (issue: string) => ({ ok: false as const, issues: [issue] })
const obj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x)
const text = (x: unknown): x is string => typeof x === "string" && x.trim().length > 0
const only = (x: Record<string, unknown>, keys: string[]) => Object.keys(x).every(k => keys.includes(k))
const same = (a: unknown, b: unknown) => stableStringify(a) === stableStringify(b)
const causes = ["missing_setup", "threshold_bias", "rule_conflict", "matchup_coverage"]
// An action's mere existence, an opening, availability or preview filtering alone is
// not evidence that a rule failed. The cause label is a hypothesis, not ground truth.
const diagnostic = ["fallback", "constraint-thenmiss", "threat-before-friendly-loss", "fallback-with-dice", "threat", "friendly-loss"]
const layerOf = (key: string) => {
  const p = parseRuleKey(key)
  return p?.layer?.kind === "general" ? "general" : p?.layer?.kind === "single" ? `single:${p.layer.label}` : null
}
const layers = (p: PatchPlanTarget) => new Map<string, GamePlanV1>([
  ["general", p.general] as const, ...p.singles.map(s => [`single:${s.label}`, s.plan] as const),
])
const planBehavior = (p: GamePlanV1) => {
  // Only the publisher writes these envelope fields; content, context, predictions,
  // phase predicates, opening, fallback and rule order are all compared verbatim.
  const { planId, parentPlanId, derivedFromPlanId, createdAt, sampling, ...rest } = p
  return rest
}
const layerRules = (plan: GamePlanV1, layer: string): ChainLayerSpec => layer === "general"
  ? { plan, layer: "general" } : { plan, layer: "single", layerLabel: layer.slice("single:".length) }

/** Compare actual single-before-general runtime order, including both rules and the entire
 * prefix before a protected rule. With unchanged phase predicates and priorities, equal
 * all-phase prefixes imply equal prefixes in every active-phase subset. This deliberately
 * refuses even potentially harmless changes ahead of a protected rule rather than guessing
 * predicate disjointness or treating matching priority numbers as matching behavior. */
function prefixIssue(before: PatchPlanTarget, after: PatchPlanTarget, protectedKeys: ReadonlySet<string>): string | null {
  const oldLayers = layers(before), newLayers = layers(after)
  for (const route of oldLayers.keys()) {
    const specs = (ls: typeof oldLayers) => (route === "general" ? ["general"] : [route, "general"]).map(k => layerRules(ls.get(k)!, k))
    const pre = combinedChain(specs(oldLayers)).map(({ rule }) => rule)
    const post = combinedChain(specs(newLayers)).map(({ rule }) => rule)
    const last = pre.reduce((n, rule, i) => protectedKeys.has(formatRuleKey(rule)) ? i : n, -1)
    if (last >= 0 && !same(pre.slice(0, last + 1), post.slice(0, last + 1))) return `protected rule ${formatRuleKey(pre[last])}: ${route} ordered prefix changed; possible shadow or override`
  }
  return null
}

export class P1Attribution {
  readonly #refs = new Map<string, P1Ref>()
  readonly #initial: PatchPlanTarget
  readonly #ruleKeys: Set<string>
  readonly #winning = new Map<string, string[]>()
  #phase: "diagnose" | "revise" | "finish" = "diagnose"
  #diagnosed = new Set<string>()
  #expected: PatchPlanTarget | null = null
  #candidateChecked = false
  get phase() { return this.#phase }

  constructor(refs: readonly P1Ref[], initial: PatchPlanTarget) {
    if (!refs.length) throw new Error("two-stage attribution requires current-run evidence references")
    if (layers(initial).size !== 1 + initial.singles.length || [...layers(initial).values()].some(p => p.version !== "GamePlanV1" || p.context.gameVersion !== "v4.0.0")) throw new Error("two-stage attribution requires unique, V4.0.0 GamePlanV1 layers")
    this.#initial = structuredClone(initial)
    this.#ruleKeys = new Set([...collectRuleKeys(initial.general, { kind: "general" }), ...initial.singles.flatMap(s => [...collectRuleKeys(s.plan, { kind: "single", label: s.label })])])
    for (const source of refs) {
      const ref = structuredClone(source)
      if (!text(ref.evidenceId) || !text(ref.gameId) || !text(ref.opponentKey) || !text(ref.layer) || !Number.isSafeInteger(ref.seq) || ref.seq < 0 || !Number.isSafeInteger(ref.gameRound) || ref.gameRound < 0 || !Array.isArray(ref.observations) || !ref.observations.every(text)) throw new Error("malformed current-run evidence catalog")
      if (this.#refs.has(ref.evidenceId)) throw new Error(`duplicate evidence_id ${ref.evidenceId}`)
      this.#refs.set(ref.evidenceId, ref)
      if (this.#isWinningHit(ref)) {
        const ids = this.#winning.get(ref.ruleKey!) ?? []
        ids.push(ref.evidenceId)
        this.#winning.set(ref.ruleKey!, ids)
      }
    }
  }

  #isWinningHit(r: P1Ref) {
    return r.outcome === "win" && r.ruleKey !== null && r.layer === layerOf(r.ruleKey) && this.#ruleKeys.has(r.ruleKey) && r.observations.includes("rule-hit")
  }

  prompt(): string {
    return ["Two-stage reflection: diagnose before changing any tree. Use only this run's displayed reference catalog. Causes are hypotheses, not established loss causes.",
      '1. {"action":"diagnose","decision":"revise","hypotheses":[{"evidence_id":"...","game_id":"...","game_round":1,"seq":3,"observation":"constraint-thenmiss","cause":"threshold_bias"}],"protected_rules":[{"rule_key":"...","evidence_id":"..."}]}',
      `Cite exact coordinates and one observed pressure/waste token (${diagnostic.join(" / ")}); cause: ${causes.join(" / ")}. Winning hit protections required (rule → one admissible winning citation): ${JSON.stringify(Object.fromEntries([...this.#winning].map(([key, ids]) => [key, ids[0]])))}`,
      'Alternatively decide "keep" with a nonempty keep_reason, grounded hypotheses and/or winning protections. Keep makes no changes.',
      '2. {"action":"patch","ops":[{"op":"revise","ruleRef":"single:0:global:4","then":{"action_case":"useSkill","skill_type":"burst"},"reason":"...","annotation":{"evidence_ids":["..."],"layer":"single:0","intent":"...","side_effects":"..."}}]}',
      'Use 1–3 different existing rules. Change when and/or then. Each ID must come from the accepted diagnosis and support this rule/layer. General requires two distinct opponent decks. Do not change a protected rule or any earlier rule on its route. No full-tree drafts, adds, removes, reorders, fallback changes or extra patch payloads.',
      '3. After an accepted patch or checked keep, {"action":"final"}; optional result may contain only predictionPostmortem and ruleVerdicts metadata.',
    ].join("\n")
  }

  diagnose(raw: unknown): Check {
    if (this.#phase !== "diagnose") return bad("diagnose: attribution already accepted")
    if (!obj(raw) || raw.action !== "diagnose" || !only(raw, ["action", "decision", "hypotheses", "protected_rules", "keep_reason"]) || !Array.isArray(raw.hypotheses) || !Array.isArray(raw.protected_rules)) return bad("diagnose: expected decision, hypotheses and protected_rules only (no tree changes)")
    const keep = raw.decision === "keep"
    if (keep ? !text(raw.keep_reason) : (raw.decision !== "revise" || raw.keep_reason !== undefined)) return bad("decision: revise, or keep with keep_reason")
    const ids = new Set<string>(), protectedKeys = new Set<string>()
    for (const [i, h] of raw.hypotheses.entries()) {
      const p = `hypotheses[${i}]`
      if (!obj(h) || !only(h, ["evidence_id", "game_id", "game_round", "seq", "observation", "cause"]) || !text(h.evidence_id)) return bad(`${p}: invalid hypothesis keys`)
      const r = this.#refs.get(h.evidence_id)
      if (!r || h.game_id !== r.gameId || h.game_round !== r.gameRound || h.seq !== r.seq) return bad(`${p}: evidence_id and game_id/game_round/seq must match one current-run reference`)
      if (!text(h.observation) || !r.observations.includes(h.observation) || !diagnostic.includes(h.observation)) return bad(`${p}.observation: cite actual pressure/waste, not availability or preview-filtering alone`)
      if (!text(h.cause) || !causes.includes(h.cause)) return bad(`${p}.cause: invalid hypothesis class`)
      if (ids.has(r.evidenceId)) return bad(`${p}.evidence_id: duplicate`)
      ids.add(r.evidenceId)
    }
    for (const [i, h] of raw.protected_rules.entries()) {
      if (!obj(h) || !only(h, ["rule_key", "evidence_id"]) || !text(h.rule_key) || !text(h.evidence_id) || !this.#winning.get(h.rule_key)?.includes(h.evidence_id) || protectedKeys.has(h.rule_key)) return bad(`protected_rules[${i}]: expected distinct current rule with matching winning hit citation`)
      protectedKeys.add(h.rule_key)
    }
    for (const k of this.#winning.keys()) if (!protectedKeys.has(k)) return bad(`protected_rules: missing winning rule ${k}`)
    if (!ids.size && !(keep && protectedKeys.size)) return bad("hypotheses: cite a supported diagnosis (checked keep may cite winning protections instead)")
    this.#diagnosed = ids
    this.#phase = keep ? "finish" : "revise"
    return good()
  }

  preparePatch(raw: unknown): Prepared {
    this.#expected = null
    this.#candidateChecked = false
    if (this.#phase !== "revise") return bad(`patch: not permitted in ${this.#phase} stage`)
    if (!obj(raw) || !only(raw, ["action", "ops", "predictionPostmortem"]) || (raw.predictionPostmortem !== undefined && !text(raw.predictionPostmortem)) || (Object.hasOwn(raw, "action") && raw.action !== "patch") || !Array.isArray(raw.ops) || !raw.ops.length || raw.ops.length > 3) return bad("patch: expected 1–3 annotated ops and no other payload")
    const ops = [], touched = new Set<string>()
    for (const [i, op] of raw.ops.entries()) {
      const path = `ops[${i}]`
      if (!obj(op) || !only(op, ["op", "ruleRef", "when", "then", "reason", "annotation", "falsifiableClaim"]) || (op.falsifiableClaim !== undefined && op.falsifiableClaim !== null && !text(op.falsifiableClaim)) || op.op !== "revise" || !text(op.ruleRef) || !text(op.reason) || (op.when === undefined && op.then === undefined)) return bad(`${path}: only behavioral revise on an existing rule is permitted`)
      const { annotation: a, ...clean } = op
      const target = layerOf(op.ruleRef)
      if (!target || !this.#ruleKeys.has(op.ruleRef) || touched.has(op.ruleRef) || this.#winning.has(op.ruleRef)) return bad(`${path}.ruleRef: unknown, repeated or protected rule ${op.ruleRef}`)
      if (!obj(a) || !only(a, ["evidence_ids", "layer", "intent", "side_effects"]) || a.layer !== target || !text(a.intent) || !text(a.side_effects) || !Array.isArray(a.evidence_ids) || !a.evidence_ids.length || new Set(a.evidence_ids).size !== a.evidence_ids.length) return bad(`${path}.annotation: require unique evidence_ids, exact target layer, intent and side_effects`)
      const opponents = new Set<string>()
      for (const id of a.evidence_ids) {
        const ref = this.#refs.get(id)
        if (!ref || !this.#diagnosed.has(id)) return bad(`${path}.annotation.evidence_ids: ${id} was not accepted in stage one`)
        if (!/^deck:(0|[1-9]\d*)$/.test(ref.opponentKey)) return bad(`${path}.annotation: source opponent identity is unverified`)
        if (ref.ruleKey !== null && (ref.ruleKey !== op.ruleRef || ref.layer !== target)) return bad(`${path}.annotation: ${id} concerns a different rule/layer`)
        if (target.startsWith("single:")) {
          const label = target.slice(7)
          // Named routes may be nonnumeric. An exact catalog layer was already
          // authenticated against the archive. Numeric route labels additionally bind
          // the deck index; unspecified/general observations cannot authorize aliases.
          if ((/^\d+$/.test(label) && ref.opponentKey !== `deck:${label}`) ||
            (ref.layer !== target && !(ref.layer === "general" && ref.ruleKey === null && ref.opponentKey === `deck:${label}`))) return bad(`${path}.annotation: evidence is not for opponent ${label}`)
        } else if (ref.layer !== "general") return bad(`${path}.annotation: single-specific evidence cannot authorize a general change`)
        opponents.add(ref.opponentKey)
      }
      if (target === "general" && opponents.size < 2) return bad(`${path}.annotation: general revisions require two distinct opponent decks`)
      touched.add(op.ruleRef)
      ops.push(clean)
    }
    const parsed = parsePlanPatchCommand({ ops, ...(raw.predictionPostmortem !== undefined ? { predictionPostmortem: raw.predictionPostmortem } : {}) }, { maxOps: 3 })
    if (!parsed.ok) return { ok: false, issues: parsed.errors }
    const applied = applyPlanPatch(this.#initial, parsed.cmd, { preserveRawFields: true })
    if (!applied.ok) return { ok: false, issues: applied.errors }
    const rules = (p: PatchPlanTarget) => new Map([...layers(p)].flatMap(([l, plan]) => combinedChain([layerRules(plan, l)]).map(({rule}) => [formatRuleKey(rule), { when: rule.when, then: rule.then }] as const)))
    const before = rules(this.#initial), after = rules(applied.portfolio)
    for (const ref of touched) if (same(before.get(ref), after.get(ref))) return bad(`ruleRef ${ref}: no behavioral change`)
    const issue = prefixIssue(this.#initial, applied.portfolio, new Set(this.#winning.keys()))
    if (issue) return bad(issue)
    this.#expected = applied.portfolio
    return { ok: true, patch: parsed.cmd }
  }

  /** Must run on the actual finalized candidate before assigning it to the working tree. */
  checkCandidate(next: PatchPlanTarget): Check {
    this.#candidateChecked = false
    const expected = this.#expected
    if (!expected || this.phase !== "revise") return bad("candidate: no accepted pending patch")
    const routing = (p: PatchPlanTarget) => p.singles.map(s => ({ label: s.label,
      ...(Object.hasOwn(s, "opponentDeckCode") && { opponentDeckCode: (s as { opponentDeckCode?: string }).opponentDeckCode }),
    }))
    if (!same(routing(this.#initial), routing(next))) return bad("candidate: single routes changed")
    const ls = layers(next)
    for (const [k, plan] of layers(expected)) if (!same(planBehavior(plan), planBehavior(ls.get(k)!))) return bad(`candidate: ${k} differs from exact annotated revisions (or protected coverage changed)`)
    this.#candidateChecked = true
    return good()
  }

  /** The caller must invoke only after all independent CLI gates accepted the change. */
  markApplied(): void {
    if (!this.#candidateChecked || this.phase !== "revise") throw new Error("markApplied: no verified pending candidate")
    this.#expected = null
    this.#candidateChecked = false
    this.#phase = "finish"
  }

  checkFinal(raw: unknown): Check {
    if (this.phase !== "finish") return bad("final: first complete an accepted patch or checked keep")
    if (!obj(raw) || raw.action !== "final" || !only(raw, ["action", "result"])) return bad("final: only an optional metadata result is permitted")
    if (Object.hasOwn(raw, "result") && (!obj(raw.result) || !only(raw.result, ["predictionPostmortem", "ruleVerdicts"]))) return bad("final.result: tree edits not allowed; metadata only")
    if (obj(raw.result)) {
      const { predictionPostmortem, ruleVerdicts } = raw.result
      if (predictionPostmortem !== undefined && !text(predictionPostmortem)) return bad("final.result.predictionPostmortem: expected text")
      if (ruleVerdicts !== undefined && (!Array.isArray(ruleVerdicts) || !ruleVerdicts.every(v => obj(v) && only(v, ["ruleRef", "verdict", "justification", "falsifiableClaim"]) && text(v.ruleRef) && text(v.justification) && ["keep", "revise", "remove"].includes(String(v.verdict)) && (v.falsifiableClaim == null || text(v.falsifiableClaim))))) return bad("final.result.ruleVerdicts: expected metadata verdict rows only")
    }
    return good()
  }
}
