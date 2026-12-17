// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

// Side-effect-free, one-decision contrasts. No simulation, learned policy, path or state-log access.
import { DICE_TYPE_NAMES } from '../../src/runtime/plan-oneshot/trace.js'
import { diceToReroll } from '../../src/runtime/plan-oneshot/tactical-reroll.js'
import type { RerollRuleV1 } from '../../src/runtime/plan-oneshot/game-plan-v1.js'
import { tacticalPredicateFieldsIn } from '../../src/runtime/plan-oneshot/evolution/v4-behavior-id.js'

type J = Record<string, any>
export const families = ['nextActive', 'frozenOrCanAct', 'withAuraCount', 'endPhaseIfBothEndNow'] as const
export type Family = typeof families[number]
export function familyOf(field: string): Family | undefined {
  // Called on tacticalPredicateFieldsIn output only (it owns the actual field grammar).
  if (field.includes('.nextActive.')) return 'nextActive'
  if (field.endsWith('.frozen') || field.endsWith('.canAct')) return 'frozenOrCanAct'
  if (field.includes('.withAura.')) return 'withAuraCount'
  if (field.startsWith('endPhase.ifBothEndNow.')) return 'endPhaseIfBothEndNow'
}
export function guardFamilies(guard: J[], outerOr = false) {
  const groups = guard.map(row => (Array.isArray(row.anyOf) ? row.anyOf : [row]).map((atom: J) =>
    tacticalPredicateFieldsIn([{ route: 'atom', plan: { field: atom.field, op: atom.op, value: atom.value } }]).map(familyOf))) as (Family | undefined)[][][]
  const present = families.filter(f => groups.some(g => g.some(refs => refs.includes(f))))
  // Forcing comparisons *using* f to false knocks out a disjunction only if every alternative uses f.
  const required = present.filter(f => {
    const tests = groups.map(g => g.length > 0 && g.every(refs => refs.includes(f)))
    return tests.length > 0 && (outerOr ? tests.every(Boolean) : tests.some(Boolean))
  })
  return { present, required }
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([k]) => k !== 'reason').sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k,v]) => [k, canonical(v)]))
  return value
}
const equal = (a: unknown, b: unknown) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b))
const bucketRows = (plan: J) => (plan.opening?.reroll ?? []).map((row: J, index: number) => ({ row, index })).filter(({ row }: {row: J}) => Array.isArray(row.buckets) && row.buckets.length > 0) as {row: J, index: number}[]
export function bucketLineage(child: J, parents: J[]) {
  const sources = parents.map(bucketRows)
  return { parentBuckets: sources.map(rs => rs.map(r => r.index)), child: bucketRows(child).map(({ row, index }) => ({
    index, intentIds: row.intentIds ?? null, unresolvedIntentIds: (row.intentIds ?? []).filter((id: string) => !child.intents?.some((n: J) => n.id === id)),
    // A byte-equivalent executable rule can have both parents as sources. Do not break that tie.
    exactRuleSources: sources.flatMap((rs, parent) => rs.filter(r => equal(r.row, row)).map(r => ({ parent, index: r.index }))),
    sameBucketsSources: sources.flatMap((rs, parent) => rs.filter(r => equal(r.row.buckets, row.buckets)).map(r => ({ parent, index: r.index }))),
  })) }
}
function rollFaces(e: J): number[] | undefined {
  const raw = e.decisionView?.dice
  if (!Array.isArray(raw) || raw.length !== e.candidateCount || !raw.length) return
  const dice = raw.map(name => (DICE_TYPE_NAMES as readonly string[]).indexOf(name))
  if (dice.every(face => face >= 0)) return dice
}
function response(row: J, dice: number[]) { return diceToReroll(row as RerollRuleV1, dice).sort((a,b) => a-b).map(face => DICE_TYPE_NAMES[face]) }
export function sameRollBucketControl(row: J, entry: J) {
  const dice = rollFaces(entry)
  if (!dice || !row.buckets?.length) return null
  const { buckets: _removed, ...legacy } = row
  const withBuckets = response(row, dice), withoutBuckets = response(legacy, dice)
  return { withBuckets, withoutBuckets, changed: !equal(withBuckets, withoutBuckets) }
}
// For replacement RPCs, core filters living non-active characters without reordering them.
// Only evaluate the two opening guard shapes for which the trace contains all inputs.
export function replacementOffControl(layerPlans: J[], side: number, e: J) {
  if (e.method !== 'chooseActive' || !(e.round > 0 && e.candidateCount > 1) || typeof e.stateSignature !== 'string' || ![0,1].includes(side)) return null
  let state: J
  try { state = JSON.parse(e.stateSignature) } catch { return null }
  const p = state.player?.[side], cs = p?.character
  if (!Array.isArray(cs) || !cs.every(c => Number.isInteger(c.id) && Number.isInteger(c.definitionId) && typeof c.defeated === 'boolean') || !cs.some(c => c.id === p.activeCharacterId && c.defeated)) return null
  const candidates = cs.filter(c => !c.defeated && c.id !== p.activeCharacterId).map(c => c.definitionId)
  const actual = e.chosen?.targetDefId
  if (candidates.length !== e.candidateCount || new Set(candidates).size !== candidates.length || !candidates.includes(actual)) return null
  const make = (alternative: number, basis: string) => ({ candidates, actual, alternative, basis, changed: actual !== alternative })
  for (const plan of layerPlans) for (const r of plan.opening?.chooseActive ?? []) {
    if (!candidates.includes(r.characterDefId)) continue
    if (r.when !== undefined && !Array.isArray(r.when)) return null
    const guard = (r.when ?? []).map((x: J) => {
      const match = typeof x.field === 'string' && /^hand\.hasCard\.(\d+)$/.exec(x.field)
      if (!match || typeof x.value !== 'boolean' || !['==','!='].includes(x.op) || !Array.isArray(p.handCard) || !p.handCard.every((c: J) => Number.isInteger(c.definitionId))) return null
      const equal = p.handCard.some((c: J) => c.definitionId === Number(match[1])) === x.value
      return x.op === '==' ? equal : !equal
    }) as (boolean | null)[]
    if (guard.includes(false)) continue
    if (guard.includes(null)) return null
    return make(r.characterDefId, 'legacy opening.chooseActive')
  }
  return make(candidates[0], 'legacy first legal candidate')
}
// This local control is intentionally narrower than a full-tree intervention: freeze the observed
// active slots, phase, legal candidates and history. At the *winning rule only*, set comparisons
// referencing one family to false. Only call if doing so logically falsifies its OWN when.
// Report a counterfactual only when the alternative follows without inventing the legal slate or
// resolving unknown guards. No estimates from distinct programs/seeds are considered causal effects.
export function guardOffControl(plan: J, layerCount: number, winner: J, e: J): { observed: unknown, alternative: unknown, changed: boolean, basis: string } | null {
  if (layerCount !== 1 || e.fallbackUsed !== false || e.search || e.spend || e.chance || e.tacticalSolver || plan.chance) return null
  if (e.method === 'rerollDice') {
    const dice = rollFaces(e)
    if (!dice) return null
    const rs: J[] = plan.opening?.reroll ?? []
    const ordered = [...rs.filter(r => r.intentIds !== undefined), ...rs.filter(r => r.intentIds === undefined)]
    const index = ordered.indexOf(winner)
    if (index < 0) return null
    const next = ordered[index+1]
    if (next && (next.intentIds !== undefined || next.when?.length)) return null
    const before = response(winner, dice), after = next ? response(next, dice) : []
    return { observed: before, alternative: after, changed: !equal(before, after), basis: next ? 'next unconditional reroll rule' : 'no remaining rule: keep_all' }
  }
  if (e.method !== 'action' || !e.chosen?.actionCase || e.candidateCount < 1) return null
  if (e.candidateCount === 1) return { observed: e.chosen.actionCase, alternative: e.chosen.actionCase, changed: false, basis: 'only one action in the frozen legal slate' }
  // Only prove a direct successor in a non-script intent's local block. Do not guess another
  // layer/phase's winning rule, fallback/search, hand filters, or different target/cost rankings.
  const intent = plan.intents?.find((i: J) => i.id === e.matchedRule?.intentId && e.intent?.id === i.id)
  if (!intent || intent.script || e.matchedRule?.scope !== 'global') return null
  const local = [...(intent.rules ?? [])].sort((a,b) => a.priority - b.priority), index = local.indexOf(winner)
  const next = index >= 0 ? local[index+1] : undefined
  if (!next || next.when?.length) return null
  if (equal(next.then, winner.then)) return { observed: e.chosen.actionCase, alternative: e.chosen.actionCase, changed: false, basis: 'next unconditional rule has identical selector, ranking and slate' }
  // The engine includes declareEnd in the legal action RPC. The production hard gates leave end
  // intact. A naked end selector needs no target, preview, affordability estimate or tie-break.
  if (equal(next.then, { action_case: 'declareEnd' })) return { observed: e.chosen.actionCase, alternative: 'declareEnd', changed: e.chosen.actionCase !== 'declareEnd', basis: 'next unconditional rule selects the always-legal declareEnd' }
  return null
}
