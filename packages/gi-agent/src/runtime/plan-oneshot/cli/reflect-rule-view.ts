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

import getData from "@gi-tcg/data"
import { ELEMENT_NAMES, isKnownPlanField } from "../fields.js"
import { SCORE_FEATURE_NAMES, type DecisionRuleV1, type GamePlanV1, type WhenConditionV1 } from "../game-plan-v1.js"
import type { PatchPlanTarget } from "../plan-patch.js"
import { parseRuleKey } from "../rule-key.js"
import { PREFER_REACTION_NAMES } from "../validate.js"

// A selector is NOT a plan or a source of replacement JSON. Opaque positions retain
// their array index; neither the name nor the contents of a rejected key leave here.
type Row = Record<string, unknown>
type Visible<T> = { value: T; complete: boolean }
type Opaque = { opaque: true }
type Atom = { field: string; op: string; value: string | number | boolean }
type Condition = Atom | Opaque | { anyOf: (Atom | Opaque)[] }
const obj = (x: unknown): x is Row => x !== null && typeof x === "object" && !Array.isArray(x)
const own = (o: Row, k: string) => Object.hasOwn(o, k)
const only = (o: Row, keys: readonly string[]) => Object.keys(o).every(k => keys.includes(k))
const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x)
const id = (x: unknown) => finite(x) && Number.isSafeInteger(x) && x > 0
const bool = (x: unknown): x is boolean => typeof x === "boolean"
const one = (xs: readonly string[]) => (x: unknown): x is string => typeof x === "string" && xs.includes(x)
const actions = ["useSkill", "playCard", "switchActive", "declareEnd", "elementalTuning"]
const ops = one(["==", "!=", ">", ">=", "<", "<="])
const skills = one(["normal_attack", "elemental_skill", "burst"])
const phaseName = one(["opening", "setup", "early", "mid", "late", "early_game", "mid_game", "late_game", "endgame", "main", "burst", "finish", "finisher", "defense", "offense", "recovery", "pressure", "fallback", "combat", "default"])
// Unlike condition values these are explicit, operator-approved identifiers used by
// routing and citation. Apply the stage's existing identifier hygiene, not a glossary.
const publicIdentifier = (x: unknown): x is string => typeof x === "string" && /^[A-Za-z0-9_.-]{1,140}$/.test(x) && !/\.\.|oracle|opponent[_-]?(?:hand|deck)|opp\.hand/i.test(x)
export const publicPhaseId = (x: unknown): x is string => publicIdentifier(x) && /^[A-Za-z0-9_-]+$/.test(x)
const publicLabel = publicIdentifier
function publicLayer(layer: string) { return layer === "general" || (layer.startsWith("single:") && publicLabel(layer.slice(7))) }
export function publicRuleRef(key: string): boolean {
  const parsed = parseRuleKey(key)
  if (!parsed || parsed.added || !finite(parsed.priority) || key.length > 140) return false
  const l = parsed.layer?.kind === "general" ? "general" : parsed.layer?.kind === "single" && publicLabel(parsed.layer.label) ? `single:${parsed.layer.label}` : null
  if (!l) return false
  const scope = parsed.scope === "phase" && publicPhaseId(parsed.phaseId) ? `phase:${parsed.phaseId}` : parsed.scope === "global" || parsed.scope === "opening" ? parsed.scope : null
  return scope !== null && key === `${l}:${scope}:${parsed.priority}` && (scope !== "opening" || parsed.priority === 0)
}

// Tags are actual frozen-version vocabulary, NOT arbitrary `[a-z_]+` strings.
let cachedTags: Set<string> | undefined
function tag(x: unknown): x is string {
  if (typeof x !== "string" || !/^[a-zA-Z][a-zA-Z_0-9]{0,63}$/.test(x)) return false
  if (!cachedTags) {
    cachedTags = new Set<string>()
    for (const def of getData("v4.0.0").entities.values()) for (const t of def.tags) cachedTags.add(String(t).toLowerCase())
  }
  return cachedTags.has(x.toLowerCase())
}
const scalarFields = new Set(["round", "turn", "actionsTakenThisTurn", "self.aliveCount", "opponent.aliveCount", "dice.total", "dice.omni", "hand.count", "self.side", "self.diceSpentThisTurn", "self.tuningsThisGame", "opponent.dice.total", "opponent.hand.count", "opp.threat.maxDamage", "opp.threat.maxDamageAfterSwitch", "opp.threat.burstP", "opp.threat.lethalP"])
const booleanFields = new Set(["self.declaredEnd", "opponent.declaredEnd", "self.canActAgainThisTurn", "self.firstMoverThisRound", "opp.threat.lethal", "opp.threat.burstReady"])
type FieldType = "number" | "boolean" | "element" | "aura" | "phase" | "action"
function publicField(x: unknown): FieldType | undefined {
  if (typeof x !== "string" || x.length > 120 || !isKnownPlanField(x)) return
  if (scalarFields.has(x)) return "number"
  if (booleanFields.has(x)) return "boolean"
  if (x === "phase") return "phase"
  if (x === "self.lastActionCase") return "action"
  const ch = /^(?:self|opponent)\.(?:active|characters\.[1-9]\d{0,7})\.(hp|maxHealth|defId|energy|maxEnergy|shield|nightsoul|alive|satied|element|aura)$/.exec(x)
  if (ch) return ch[1] === "aura" || ch[1] === "element" ? ch[1] : ["alive", "satied"].includes(ch[1]!) ? "boolean" : "number"
  if (/^(?:dice\.(?:cryo|hydro|pyro|electro|anemo|geo|dendro)(?:\+omni)?|(?:self|opponent)\.(?:summons|supports)\.count|opp\.threat\.maxDamageWithinActions\.[1-9]|(?:self|opp)\.cardPlayedThisGame\.[1-9]\d{0,7}|hand\.countAttached\.[1-9]\d{0,7}|dice\.canReach\.(?:cryo|hydro|pyro|electro|anemo|geo|dendro)Omni\.withinTunings\.(?:[0-9]|1[0-6]))$/.test(x)) return "number"
  if (/^(?:hand\.(?:hasCard|(?:[1-9]\d{0,7}\.)?attached)\.[1-9]\d{0,7}|self\.skillUsedThisTurn\.(?:normal_attack|elemental_skill|burst)|self\.cardPlayedThisTurn\.[1-9]\d{0,7}|(?:self|opponent)\.(?:(?:active|characters\.[1-9]\d{0,7})\.hasStatus|(?:summons|supports|combatStatus)\.has)\.[1-9]\d{0,7}|self\.canAfford\.[1-9]\d{0,7}\.withinTunings\.(?:[0-9]|1[0-6]))$/.test(x)) return "boolean"
  const tagged = /^(hand\.countWithTag|(?:self|opponent)\.(?:active|characters\.[1-9]\d{0,7})\.equipped)\.([a-z_]+)$/.exec(x)
  if (tagged && tag(tagged[2])) return tagged[1] === "hand.countWithTag" ? "number" : "boolean"
  // Do not render custom flag/variable names, opponent hand priors, or hidden posteriors.
}
function literal(type: FieldType, x: unknown, phaseIds: ReadonlySet<string>): x is string | number | boolean {
  if (typeof x === "string" && x.startsWith("$")) {
    const rhs = publicField(x.slice(1))
    return rhs !== undefined && rhs === type
  }
  switch (type) {
    case "number": return finite(x)
    case "boolean": return bool(x)
    case "phase": return x === "none" || phaseName(x) || (publicPhaseId(x) && phaseIds.has(x))
    case "element": return one(ELEMENT_NAMES)(x)
    case "aura": return one(["none", "cryo_dendro", "cryo", "hydro", "pyro", "electro", "dendro"])(x)
    case "action": return x === "none" || one(actions)(x)
  }
}
function atom(x: unknown, phaseIds: ReadonlySet<string>): Atom | Opaque {
  if (obj(x) && only(x, ["field", "op", "value"]) && typeof x.field === "string" && ops(x.op)) {
    const t = publicField(x.field)
    if (t && (t === "number" || x.op === "==" || x.op === "!=") && literal(t, x.value, phaseIds)) return { field: x.field, op: x.op, value: x.value }
  }
  return { opaque: true }
}
function conditions(x: unknown, phaseIds: ReadonlySet<string>): Visible<Condition[]> {
  if (x === undefined) return { value: [], complete: true }
  if (!Array.isArray(x)) return { value: [{ opaque: true }], complete: false }
  let complete = true
  const observed = (v: unknown) => { const a = atom(v, phaseIds); if ("opaque" in a) complete = false; return a }
  return { value: x.map(v => obj(v) && only(v, ["anyOf"]) && Array.isArray(v.anyOf) && v.anyOf.length ? { anyOf: v.anyOf.map(observed) } : observed(v)), complete }
}

type ReadValue = (x: unknown) => Visible<unknown>
const scalar = (accept: (x: unknown) => boolean): ReadValue => x => accept(x) ? { complete: true, value: x } : { complete: false, value: undefined }
function arrayOf(read: ReadValue): ReadValue {
  return x => {
    if (!Array.isArray(x)) return { value: undefined, complete: false }
    const items = x.map(read)
    return { value: items.map(i => i.value ?? { opaque: true }), complete: items.every(i => i.complete) }
  }
}
function section(x: unknown, schema: Record<string, ReadValue>): Visible<Row> {
  const value: Row = {}
  if (!obj(x)) return { value, complete: false }
  let complete = true
  for (const k of Object.keys(x)) {
    if (!own(schema, k)) { complete = false; continue }
    const item = schema[k]!(x[k])
    if (item.value !== undefined) value[k] = item.value
    if (!item.complete) complete = false
  }
  return { value, complete }
}
const score = (x: unknown) => section(x, {
  damage: scalar(finite), cost: scalar(finite), killBonus: scalar(finite), clamp: scalar(bool),
  feature: arrayOf(v => section(v, { name: scalar(one(SCORE_FEATURE_NAMES)), weight: scalar(finite) })),
})
const discard = (x: unknown) => section(x, {
  allow_def_ids: arrayOf(scalar(id)), forbid_def_ids: arrayOf(scalar(id)),
  allow_tags: arrayOf(scalar(tag)), forbid_tags: arrayOf(scalar(tag)),
  duplicates_only: scalar(bool), prefer: arrayOf(scalar(v => v === "*" || id(v))),
})
function action(x: unknown) {
  const v = section(x, { action_case: scalar(one(actions)), skill_type: scalar(skills), skill_def_id: scalar(id), card_def_id: scalar(id),
    target: scalar(t => id(t) || t === "opponent.active" || t === "opponent.benched"), damage_min: scalar(t => finite(t) && t >= 0),
    kills: scalar(bool), allow_effectless: scalar(bool), card_tag: scalar(tag), require_tag: scalar(tag),
    prefer_reaction: arrayOf(scalar(t => typeof t === "string" && PREFER_REACTION_NAMES.has(t.toLowerCase()))), scoreWeights: score, discard,
  })
  if (!own(v.value, "action_case")) v.complete = false
  return v
}
const status = (v: boolean) => v ? "complete" as const : "partial" as const
function* entries(layer: string, plan: GamePlanV1) {
  if (!publicLayer(layer)) throw new Error("selectors: unsupported layer identifier")
  for (const rule of plan.rules ?? []) yield { ref: `${layer}:global:${rule.priority}`, rule, phase: undefined }
  for (const phase of plan.phases ?? []) {
    if (!publicPhaseId(phase.phaseId)) throw new Error("selectors: unsupported phase identifier")
    for (const rule of phase.rules) yield { ref: `${layer}:phase:${phase.phaseId}:${rule.priority}`, rule, phase }
  }
}
/** Revision stage only. No project/model-supplied strings pass through as prose. */
export function selectors(layer: string, plan: GamePlanV1) {
  const phaseIds = new Set((plan.phases ?? []).map(p => p.phaseId))
  return [...entries(layer, plan)].map(({ ref, rule, phase }) => {
    if (!publicRuleRef(ref)) throw new Error("selectors: unsupported rule identifier")
    const when = conditions(rule.when, phaseIds), then = action(rule.then), phaseWhen = conditions(phase?.when, phaseIds)
    const effectsComplete = !(rule.sets?.length || rule.setsTurn?.length) && only(rule as unknown as Row, ["priority", "when", "then", "reason", "sets", "setsTurn"])
    return { ref, priority: rule.priority, when: when.value, then: then.value, ...(phase ? { phaseWhen: phaseWhen.value } : {}),
      completeness: { when: status(when.complete), then: status(then.complete), phaseWhen: status(phaseWhen.complete), effects: status(effectsComplete) } }
  })
}

// In a complete, ordered conjunction/disjunction only a single literal may change. Do
// not parse a shortened display as a whole replacement, even if the patch would validate.
function changes(a: Condition[], b: Condition[]): number {
  if (a.length !== b.length) return Infinity
  let n = 0
  for (const [i, x] of a.entries()) {
    const y = b[i]!
    if ("anyOf" in x && "anyOf" in y) n += changes(x.anyOf, y.anyOf)
    else if ("field" in x && "field" in y && x.field === y.field && x.op === y.op) n += Number(x.value !== y.value)
    else return Infinity
  }
  return n
}
// Preserve existing selectors, including nested score feature names. New parameters can
// be supplied; silently erasing a prior tag, target, reaction or feature cannot count as
// editing a threshold/weight. The actual strict plan validator still owns game legality.
function retains(old: unknown, next: unknown): boolean {
  if (Array.isArray(old)) return Array.isArray(next) && next.length >= old.length && old.every((v, i) => obj(v)
    ? obj(next[i]) && (!own(v, "name") || v.name === next[i].name) && retains(v, next[i]) : next[i] === v)
  return !obj(old) || (obj(next) && Object.keys(old).every(k => own(next, k) && retains(old[k], next[k])))
}

type Resolved = { ok: true; command: Row } | { ok: false; issues: string[] }
const reject = (p: string): Resolved => ({ ok: false, issues: [p] })
/** Expand a local edit without ever putting the expanded private predicates in a prompt,
 * transcript, rejection or evidence record. Keep the wire command for logging/repair. */
export function resolveProjectedPatch(working: PatchPlanTarget, command: unknown): Resolved {
  if (!obj(command) || !Array.isArray(command.ops) || !command.ops.length) return reject("ops: expected a nonempty patch")
  if (!only(command, ["action", "ops", "predictionPostmortem"]) || (own(command, "action") && command.action !== "patch")) return reject("ops: only an ordinary patch envelope is permitted")
  const rules = new Map<string, { rule: DecisionRuleV1; phaseIds: ReadonlySet<string> }>()
  for (const [layer, plan] of [["general", working.general] as const, ...working.singles.map(s => [`single:${s.label}`, s.plan] as const)]) {
    if (!publicLayer(layer) || plan.phases?.some(p => !publicPhaseId(p.phaseId))) return reject("ops: unsupported layer or phase identifier")
    const phaseIds = new Set((plan.phases ?? []).map(p => p.phaseId))
    for (const { ref, rule } of entries(layer, plan)) {
      if (!publicRuleRef(ref) || rules.has(ref)) return reject("ops: invalid or ambiguous existing rule")
      rules.set(ref, { rule, phaseIds })
    }
  }
  const ops: Row[] = [], touched = new Set<string>()
  for (const [i, op] of command.ops.entries()) {
    const path = `ops[${i}]`
    if (!obj(op) || op.op !== "revise" || typeof op.ruleRef !== "string" || touched.has(op.ruleRef)) return reject(`${path}: only unique existing rule revisions are visible`)
    const entry = rules.get(op.ruleRef)
    if (!entry) return reject(`${path}.ruleRef: unknown rule`)
    const { rule, phaseIds } = entry
    touched.add(op.ruleRef)
    const out = { ...op }
    const before = conditions(rule.when, phaseIds)
    if (own(op, "when_edit")) {
      const e = op.when_edit
      if (own(op, "when") || !obj(e) || !only(e, ["index", "member", "value"]) || !Number.isSafeInteger(e.index) || !Array.isArray(rule.when)) return reject(`${path}.when_edit: expected exactly one indexed value edit`)
      const i = e.index as number, group = before.value[i]
      if (!group) return reject(`${path}.when_edit.index: index outside displayed predicates`)
      const member = own(e, "member") ? e.member : undefined
      const target = "anyOf" in group && Number.isSafeInteger(member) ? group.anyOf[member as number] : member === undefined && "field" in group ? group : undefined
      const t = target && "field" in target && publicField(target.field)
      if (!t || !literal(t, e.value, phaseIds)) return reject(`${path}.when_edit.value: only a visible atom of matching type may be edited`)
      const when = structuredClone(rule.when)
      const replacement = { ...target, value: e.value } as WhenConditionV1
      if (member === undefined) when[i] = replacement
      else {
        const item = when[i]!
        if (!("anyOf" in item) || "anyOf" in replacement) return reject(`${path}.when_edit.member: expected visible anyOf member`)
        item.anyOf[member as number] = replacement
      }
      delete out.when_edit
      out.when = when
    } else if (own(op, "when")) {
      const next = conditions(op.when, phaseIds)
      if (!Array.isArray(op.when) || !before.complete || !next.complete || changes(before.value, next.value) > 1) return reject(`${path}.when: preserve all predicates in order; change one public value or use when_edit`)
    }
    if (own(op, "then")) {
      const old = action(rule.then), next = action(op.then)
      if (!old.complete || !next.complete || !retains(old.value, next.value)) return reject(`${path}.then: do not replace opaque selectors or omit existing parameters`)
    }
    ops.push(out)
  }
  return { ok: true, command: { ...command, ops } }
}

export function checkProjectedPatch(working: PatchPlanTarget, command: unknown): string[] {
  const r = resolveProjectedPatch(working, command)
  return r.ok ? [] : r.issues
}
