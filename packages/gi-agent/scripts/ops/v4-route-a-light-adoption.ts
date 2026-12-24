// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

/** Offline analysis only. From repo root: pnpm exec gnx packages/gi-agent/scripts/ops/v4-route-a-light-adoption.ts
 * No runner/actor imports, model transcripts, state-log reconstruction or game replay. */
import { lstatSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ROUTE_A_PLAN_FEATURES, behaviorIdOf, tacticalPredicateFieldsIn } from '../../src/runtime/plan-oneshot/evolution/v4-behavior-id.js'
import { computePlanId } from '../../src/runtime/plan-oneshot/validate.js'
import { computePortfolioId } from '../../src/runtime/plan-oneshot/portfolio.js'
import { parseRuleKey } from '../../src/runtime/plan-oneshot/rule-key.js'
import { generalStageCoverageIssues } from '../../src/runtime/plan-oneshot/v4-stage-gate.js'
import type { GamePlanV2 } from '../../src/runtime/plan-oneshot/game-plan-v2.js'

import { bucketLineage, families, familyOf, guardFamilies, guardOffControl, replacementOffControl, sameRollBucketControl } from './v4-route-a-light-controls.js'

// Disk JSON has optional keys and several different versions. Validate joins at their use sites.
type J = Record<string, any>
type Counts = Record<string, number>
const arms = ['v3-me-mental', 'v4-me-mental'] as const
const repo = resolve(import.meta.dirname, '../../../..')
const paid = (run: '01' | '02') => join(repo, `packages/gi-agent/output/v4-route-a-paid-light-repository-${run}`)
const slash = (p: string) => p.split(sep).join('/')
const beneath = (root: string, path: string) => { const r = relative(root, path); return r !== '..' && !r.startsWith('..' + sep) && !isAbsolute(r) }
const obj = (x: unknown): x is J => x !== null && typeof x === 'object' && !Array.isArray(x)
const rows = (x: unknown): J[] => Array.isArray(x) ? x.filter(obj) : []
const unique = <T>(xs: T[]) => [...new Set(xs)]
const inc = (c: Counts, k: string, n = 1) => { c[k] = (c[k] ?? 0) + n }
const counts = (): Counts => Object.create(null)
function need(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message) }
const reason = (e: unknown) => e instanceof SyntaxError ? 'invalid JSON' : e instanceof Error ? e.message : 'invalid artifact'
const NA = (why: string) => ({ status: 'N/A', reason: why, independentLayers: null, features: null })
const isId = (x: unknown) => typeof x === 'string' && /^[a-f\d]{64}$/.test(x)
const has = (row: J, key: string) => Object.hasOwn(row, key)

// Never open an artifact-supplied absolute path. Names/directories are allow-listed below;
// reject symlinks (including Windows junctions) before reading/listing each component.
function checked(path: string) {
  need(beneath(repo, path), 'outside repository')
  let p = repo
  for (const part of relative(repo, path).split(sep).filter(Boolean)) {
    need(!/^(?:\.env(?:\.|$)|H_v4)/i.test(part), 'forbidden path component')
    p = join(p, part)
    const stat = lstatSync(p, { throwIfNoEntry: false })
    if (!stat) return undefined
    need(!stat.isSymbolicLink(), 'linked artifact path refused')
  }
  return lstatSync(p)
}
function names(path: string, pattern: RegExp, dirs: boolean) {
  if (!checked(path)?.isDirectory()) return []
  return readdirSync(path, { withFileTypes: true }).filter(x => pattern.test(x.name) && (dirs ? x.isDirectory() : x.isFile())).map(x => x.name).sort()
}
function read(path: string): J {
  need(checked(path)?.isFile(), `missing regular file: ${slash(relative(repo, path))}`)
  const x: unknown = JSON.parse(readFileSync(path, 'utf8'))
  need(obj(x), 'expected JSON object'); return x
}
const optional = (path: string) => checked(path) ? read(path) : undefined

type V4PlanFeature = (typeof ROUTE_A_PLAN_FEATURES)[number]
type Layer = { route: string, path: string, plan: J, id: string, deck?: string, mesh: boolean, fields: Record<V4PlanFeature, Counts> }
type Portfolio = { path: string, layers: Layer[], generalId: string, hash: string, id: string }
const featureMap = <T>(fn: (feature: V4PlanFeature) => T) => Object.fromEntries(ROUTE_A_PLAN_FEATURES.map(f => [f, fn(f)])) as Record<V4PlanFeature, T>
const handKeys = ['protect', 'preferDiscard', 'latePlayMaxRound'] as const
const rollKeys = ['buckets', 'intentIds', 'keepOmni'] as const
// Count condition operands, including $field RHS; never scan prose, metadata or transcripts.
function atomRefs(raw: unknown): string[] {
  if (!obj(raw) || typeof raw.field !== 'string' || typeof raw.op !== 'string') return []
  const found = tacticalPredicateFieldsIn([{ route: 'atom', plan: { field: raw.field, op: raw.op, value: raw.value } }])
  return [raw.field, ...(typeof raw.value === 'string' && raw.value.startsWith('$') ? [raw.value.slice(1)] : [])].filter(f => found.includes(f))
}
function fieldCounts(plan: J) {
  const fs = featureMap(() => counts())
  const policy = (owner: J, prefix: string) => { if (has(owner, 'handPolicy')) inc(fs.handPolicy, prefix + 'handPolicy') }
  policy(plan, '')
  if (has(plan, 'onDefeatChooseActive')) inc(fs.onDefeatChooseActive, 'onDefeatChooseActive')
  for (const i of rows(plan.intents)) {
    policy(i, 'intents[].')
    if (has(i, 'phaseClass')) inc(fs.intentPhaseClass, 'intents[].phaseClass')
    if (has(i, 'allowEarlyEndForInitiative')) inc(fs.initiativeEarlyEnd, 'intents[].allowEarlyEndForInitiative')
  }
  for (const r of rows(plan.opening?.reroll)) for (const k of rollKeys) if (has(r, k)) inc(fs.rerollBuckets, 'opening.reroll[].' + k)
  const walk = (x: unknown) => {
    if (Array.isArray(x)) x.forEach(walk)
    else if (obj(x)) { atomRefs(x).forEach(f => inc(fs.tacticalPredicates, f)); Object.values(x).forEach(walk) }
  }
  walk(plan) // same structural condition-node domain as tacticalPredicateFieldsIn, including future plan sections
  return fs
}
function loadPortfolio(root: string, file: string, cfg: J): Portfolio {
  const mf = read(file)
  need(mf.version === 'PlanPortfolioV1' && Array.isArray(mf.singles), 'invalid manifest')
  const layer = (route: string, ref: unknown, deck?: string): Layer => {
    need(typeof ref === 'string' && /^plans\/(general|single\.[\w.-]+)\.[\w-]+\.json$/.test(ref), 'unexpected plan reference')
    const path = join(dirname(file), ref), plan = read(path), id = computePlanId(plan as GamePlanV2)
    need(plan.planId === id && ['GamePlanV1', 'GamePlanV2'].includes(plan.version) && plan.context?.deckCode === cfg.deckCode && plan.context.gameVersion === cfg.gameVersion, 'plan identity/context mismatch')
    need(deck === undefined ? plan.context.opponent?.kind === 'unknown_deck' : plan.context.opponent?.kind === 'known_deck' && plan.context.opponent.deckCode === deck, 'opponent context mismatch')
    const mesh = route === 'general' && plan.version === 'GamePlanV2' && !generalStageCoverageIssues(plan).length
    return { route, id, path: slash(relative(root, path)), plan, deck, mesh, fields: fieldCounts(plan) }
  }
  const general = layer('general', mf.generalPlan)
  const singles = mf.singles.map((s: J) => {
    const label = s.label ?? s.opponentDeckCode
    need(typeof label === 'string' && label.length && !label.includes(':') && typeof s.opponentDeckCode === 'string', 'invalid single')
    return layer(`single:${label}`, s.planRef, s.opponentDeckCode)
  }) as Layer[]
  const layers = [general, ...singles]
  need(mf.lineage?.generalId === general.id && obj(mf.lineage.singles) && singles.every(s => mf.lineage.singles[s.route.slice(7)] === s.id), 'manifest lineage mismatch')
  need(unique(singles.map(s => s.deck)).length === singles.length && unique(layers.map(l => l.route)).length === layers.length, 'duplicate opponent route')
  const generalId = behaviorIdOf([general], cfg.runConfig), hash = behaviorIdOf(layers, cfg.runConfig)
  const id = computePortfolioId({ generalId: general.id, singles: singles.map(s => ({ label: s.route.slice(7), opponentDeckCode: s.deck!, planId: s.id })) })
  return { path: slash(relative(root, file)), layers, generalId, hash, id }
}
const baseFields: Record<V4PlanFeature, string[]> = { fullCycleIntentMesh: [], handPolicy: ['handPolicy', 'intents[].handPolicy'], initiativeEarlyEnd: ['intents[].allowEarlyEndForInitiative'], intentPhaseClass: ['intents[].phaseClass'], onDefeatChooseActive: ['onDefeatChooseActive'], rerollBuckets: rollKeys.map(k => 'opening.reroll[].' + k), tacticalPredicates: [] }
const ratio = (hits: number, denominator: number) => ({ hits, denominator, rate: denominator ? hits / denominator : null })
function cohort(layers: Layer[], status = 'observed') {
  const N = layers.length
  const freq = (hits: number[]) => ({ occurrences: hits.reduce((a, b) => a + b, 0), layersWith: hits.filter(x => x > 0).length, denominator: N, rate: ratio(hits.filter(x => x > 0).length, N).rate })
  return { status, independentLayers: N, layers: layers.map(l => ({ route: l.route, planId: l.id, source: l.path })), features: featureMap(f => {
    if (f === 'fullCycleIntentMesh') {
      const generals = layers.filter(l => l.route === 'general')
      return { fieldOccurrences: null, passingGeneralLayers: generals.filter(l => l.mesh).length, denominator: generals.length, rate: ratio(generals.filter(l => l.mesh).length, generals.length).rate, criterion: 'General-only structural gate; not a field. No gate on Singles.' }
    }
    const keys = unique([...baseFields[f], ...layers.flatMap(l => Object.keys(l.fields[f]))]).sort()
    return { ...freq(layers.map(l => Object.values(l.fields[f]).reduce((a, b) => a + b, 0))), ...(f === 'tacticalPredicates' ? { families: Object.fromEntries(families.map(family => [family, freq(layers.map(l => Object.entries(l.fields[f]).reduce((n,[field,v]) => n + (familyOf(field) === family ? v : 0), 0)))])) } : {}), fields: Object.fromEntries(keys.map(k => [k, freq(layers.map(l => l.fields[f][k] ?? 0))])) }
  }) }
}

// Exact methods/owners: the header gives the routed stack, NOT the winning rule layer.
function owner(layers: Layer[], tag?: J | null) {
  return layers.find(l => l.route === (tag?.layer === 'single' ? `single:${tag.layerLabel}` : tag?.layer === 'general' ? 'general' : null))
}
function node(l: Layer | undefined, id: unknown) { return typeof id === 'string' ? rows(l?.plan.intents).find(i => i.id === id) : undefined }
type Rule = { row: J, path: string, guard: J[], intent?: J }
function matched(l: Layer, e: J): Rule | undefined {
  const m = e.matchedRule, p = l.plan, method = e.method
  if (!obj(m)) return undefined
  let options: J[], path: string, which: J | undefined
  if (m.scope === 'opening') {
    if (m.priority !== 0) return undefined
    if (method === 'rerollDice') { options = rows(p.opening?.reroll); path = 'opening.reroll' }
    else if (method === 'chooseActive') { options = rows(p.opening?.chooseActive); path = 'opening.chooseActive' }
    else if (method === 'selectCard') { options = rows(p.selectCard); path = 'selectCard' }
    else return undefined // mulligan is an aggregate reason, not one identifiable rule
  } else if (method !== 'action') return undefined
  else if (m.intentId !== undefined) {
    which = node(l, m.intentId)
    if (!which || e.intent?.layer !== l.route || e.intent?.id !== which.id) return undefined
    path = `intents[id=${which.id}]`
    if (m.scope === 'script' && Number.isInteger(m.scriptStep) && m.scriptStep === m.priority) {
      const row = which.script?.steps?.[m.scriptStep]
      return row && row.reason === m.reason ? { row, path: `${path}.script.steps[${m.scriptStep}]`, guard: rows(row.checkpoint), intent: which } : undefined
    }
    if (m.scope !== 'global') return undefined
    options = rows(which.rules); path += '.rules'
  } else if (m.scope === 'phase') {
    options = rows(rows(p.phases).find(x => x.phaseId === e.phaseId)?.rules); path = `phases[id=${e.phaseId}].rules`
  } else if (m.scope === 'global') { options = rows(p.rules); path = 'rules' }
  else return undefined
  // Exact equality is just the producer's rule identifier for opening, never a keyword classifier.
  const candidates = options.map((row, i) => ({ row, i })).filter(({ row }) => row.reason === m.reason && (m.scope === 'opening' || row.priority === m.priority))
  if (candidates.length !== 1) return undefined
  const { row, i } = candidates[0]!
  const phaseGuard = m.scope === 'phase' ? rows(rows(p.phases).find(x => x.phaseId === e.phaseId)?.when) : []
  return { row, path: `${path}[${i}]`, guard: [...phaseGuard, ...rows(row.when)], intent: which }
}
const meterNames: Record<V4PlanFeature, string[]> = {
  rerollBuckets: ['rerollRPCWithDice', 'routedBucketPolicy', 'matchedBucketRule', 'matchedIntentScopedRule', 'unresolvedRerollRule', 'comparableSameRule', 'differentRerollFaces'],
  onDefeatChooseActive: ['postOpeningRPC', 'multipleCandidates', 'multipleWithRoutedPolicy', 'confirmedPolicyPick', 'legacyOpening', 'firstCandidate'],
  initiativeEarlyEnd: ['observedFlaggedSuccess', 'flaggedSuccessOpponentStillPlaying', 'flaggedSuccessOpponentStatusUnknown', 'solverInitiativeCommit'],
  intentPhaseClass: ['activeTaggedIntent', 'taggedIntentRuleAction'],
  fullCycleIntentMesh: ['meshGeneralInActionStack', 'activeStage', 'declaredCrossStageEdge', 'stageLocalRuleAction', 'sameGameOrderedThreeStageActions'],
  handPolicy: ['routedPolicyAction', 'policyActionHandVisible', 'observedPolicyTargetInHandWindow', 'observedPreferredDiscard'],
  tacticalPredicates: ['withPredicatesInStack', 'thenMissTacticalRule', 'winningRuleHasPredicate', 'winningRuleRequiresTacticalTruth', 'intentTransitionGuardRequiresTacticalTruth'],
}
const limits: Record<V4PlanFeature, string> = {
  rerollBuckets: 'Count actual non-empty bucket algorithm only on a unique matched reroll rule. intentIds alone is a separate scope hit. RPC return not logged directly. For sameRule control, reconstruct returned faces for unique winning rule on recorded ordered dice, then recompute without buckets. This is not a counterfactual game result.',
  onDefeatChooseActive: 'Round > 0 chooseActive; only >1 candidates has a choice. Actual requires policy source + owner + ruleIndex + chosen target. Not a change vs legacy.',
  initiativeEarlyEnd: 'A true flag on the success-verdict intent is a prerequisite, not an early end. Only tacticalSolver.decision=initiative + matching owner/id + declareEnd is a commit. Solver disabled in both light arms.',
  intentPhaseClass: 'Pure annotation. Tagged active states and same-owner intent-local rule actions are observations; the label itself never selects an action.',
  fullCycleIntentMesh: 'Passing General only. Active states, traced declared cross-stage edges and selected intent rules are separate. Three-stage witness requires opening, convert and close rule actions in order in one game. No ablation.',
  handPolicy: 'Presence in routed stack; card present in visible hand and round window (when not proven); preference-consistent discard is not proof of a filter or tie-break. Missing pre-filter slate/alternative: actual changed choice is N/A.',
  tacticalPredicates: 'Condition references, not prose. A uniquely matched winning rule containing a predicate differs from one requiring a true tactical atom (conjunct or all alternatives tactical). Transition guards counted separately, not attributed to actions. Local pointwise changes require a mechanically identified alternative (see predicateFamilies). All unexamined controls are unidentified.',
}
export class Meters { // also usable for in-memory regression checks; importing this module never opens a run

  n = featureMap(f => Object.fromEntries(meterNames[f].map(k => [k, 0])) as Counts)
  details = counts()
  examples: Record<string, { at: string, plan?: string, rule?: string }> = Object.create(null)
  games = 0
  decisions = counts()
  byOwner = counts()
  bucketByRow = counts()
  replacementControl = { compared: 0, changed: 0, pairs: counts() }
  familyCounts = Object.fromEntries(families.map(f => [f, {inStack: 0, winning: 0, required: 0, transition: 0, compared: 0, changed: 0}]))
  witnesses: Record<string, J> = Object.create(null)
  observe(trace: J, layers: Layer[], path: string) {
    this.games++
    let progress = 0
    const stackFamilies = unique(layers.flatMap(l => Object.keys(l.fields.tacticalPredicates).map(familyOf))).filter(f => f !== undefined)
    for (const e of rows(trace.entries)) {
      inc(this.decisions, e.method)
      const hit = (f: V4PlanFeature, key: string, l?: Layer, rule?: string, sub?: string) => {
        inc(this.n[f], key)
        const k = `${f}.${key}` + (sub ? `:${sub}` : '')
        if (sub) inc(this.details, k)
        if (l) inc(this.byOwner, `${l.route}/${l.id}/${f}.${key}`)
        this.examples[k] ??= { at: `${path}#seq=${e.seq}`, plan: l?.path, rule }
      }
      const select = e.chosen?.actionCase, native = !!select && e.fallbackUsed === false && !e.search && !e.spend && !e.chance && !['lethal', 'initiative'].includes(e.tacticalSolver?.decision)
      const win = owner(layers, e.matchedRule), r = native && win ? matched(win, e) : undefined
      const il = layers.find(l => l.route === e.intent?.layer), it = node(il, e.intent?.id)
      const eqAction = r && (e.method !== 'action' || r.row.then?.action_case === select || r.row.then?.action_case === undefined)
      const tactical = (guard: J[], any = false) => {
        const alternatives = guard.map(x => Array.isArray(x.anyOf) ? rows(x.anyOf).map(atomRefs) : [atomRefs(x)])
        const certain = alternatives.map(g => g.length > 0 && g.every(refs => refs.length > 0))
        return { present: alternatives.flat(2).length > 0, required: certain.length > 0 && (any ? certain.every(Boolean) : certain.some(Boolean)) }
      }
      for (const f of stackFamilies) this.familyCounts[f]!.inStack++
      const tacticalGuard = (guard: J[], any: boolean, l: Layer, loc: string) => {
        if (tactical(guard, any).required) hit('tacticalPredicates', 'intentTransitionGuardRequiresTacticalTruth', l, loc)
        for (const f of guardFamilies(guard, any).required) this.familyCounts[f]!.transition++
      }
      const witness = (key: string, values: J, l?: Layer, rule?: string) => { this.witnesses[key] ??= { at: `${path}#seq=${e.seq}`, plan: l?.path, rule, ...values } }
      if (layers.some(l => Object.keys(l.fields.tacticalPredicates).length)) hit('tacticalPredicates', 'withPredicatesInStack')
      let guard = r?.guard, guardPath = r?.path, guardOwner = win
      if (e.method === 'rerollDice' && e.candidateCount > 0) {
        hit('rerollBuckets', 'rerollRPCWithDice')
        if (layers.some(l => rows(l.plan.opening?.reroll).some(x => x.buckets?.length))) hit('rerollBuckets', 'routedBucketPolicy')
        if (native && select === 'rerollDice' && e.matchedRule && !r) hit('rerollBuckets', 'unresolvedRerollRule')
        if (r && select === 'rerollDice') {
          if (r.row.buckets?.length) {
            hit('rerollBuckets', 'matchedBucketRule', win, r.path)
            inc(this.bucketByRow, `${win!.route}/${win!.id}/${r.path}`)
            const cf = sameRollBucketControl(r.row, e)
            if (cf) {
              hit('rerollBuckets', 'comparableSameRule', win, r.path)
              if (cf.changed) hit('rerollBuckets', 'differentRerollFaces', win, r.path)
              witness(`bucket:${cf.changed ? 'changed' : 'same'}`, cf, win, r.path)
            }
          }
          if (r.row.intentIds?.length) hit('rerollBuckets', 'matchedIntentScopedRule', win, r.path)
        }
      }
      if (e.method === 'chooseActive' && e.round > 0) {
        hit('onDefeatChooseActive', 'postOpeningRPC')
        const d = e.defeatReplacement
        if (e.candidateCount > 1) {
          hit('onDefeatChooseActive', 'multipleCandidates')
          if (layers.some(l => rows(l.plan.onDefeatChooseActive).length)) hit('onDefeatChooseActive', 'multipleWithRoutedPolicy')
          const dl = owner(layers, d), i = d?.ruleIndex, row = dl?.plan.onDefeatChooseActive?.[i]
          if (d?.source === 'onDefeatChooseActive' && Number.isInteger(i) && row && native && select === 'switchActive' && e.chosen.targetDefId === row.targetDefId) {
            guard = rows(row.when); guardOwner = dl; guardPath = `onDefeatChooseActive[${i}]`
            hit('onDefeatChooseActive', 'confirmedPolicyPick', dl, guardPath)
            const cf = replacementOffControl(layers.map(l => l.plan), trace.side, e)
            if (cf) {
              this.replacementControl.compared++
              if (cf.changed) this.replacementControl.changed++
              inc(this.replacementControl.pairs, `${cf.actual} vs ${cf.alternative}`)
              witness(`replacement:${cf.changed ? 'changed' : 'same'}`, cf, dl, guardPath)
            }
          }
        }
        if (d?.source === 'legacy_opening') hit('onDefeatChooseActive', 'legacyOpening')
        if (d?.source === 'first_candidate') hit('onDefeatChooseActive', 'firstCandidate')
      }
      if (guard && (eqAction || e.method === 'chooseActive' && e.defeatReplacement?.source === 'onDefeatChooseActive')) {
        const g = tactical(guard)
        const group = guardFamilies(guard)
        for (const f of group.present) this.familyCounts[f]!.winning++
        for (const f of group.required) {
          this.familyCounts[f]!.required++
          witness(`predicate:${f}:winning`, { action: e.chosen, method: e.method }, guardOwner, guardPath)
          if (!guardOwner || !r || !guardFamilies(rows(r.row.when)).required.includes(f)) continue
          const cf = guardOffControl(guardOwner.plan, layers.length, r.row, e)
          if (cf) {
            this.familyCounts[f]!.compared++
            if (cf.changed) this.familyCounts[f]!.changed++
            witness(`predicate:${f}:${cf.changed ? 'changed' : 'same'}`, cf, guardOwner, guardPath)
          }
        }
        if (g.present) hit('tacticalPredicates', 'winningRuleHasPredicate', guardOwner, guardPath)
        if (g.required) hit('tacticalPredicates', 'winningRuleRequiresTacticalTruth', guardOwner, guardPath)
      }
      if (e.method !== 'action') continue
      for (const key of unique<string>(Array.isArray(e.thenMiss) ? e.thenMiss : [])) {
        const k = typeof key === 'string' ? parseRuleKey(key, { evolutionV3: true }) : null
        if (!k || k.added || !['global', 'phase', 'script'].includes(k.scope)) continue
        const l = owner(layers, { layer: k.layer?.kind, layerLabel: k.layer?.kind === 'single' ? k.layer.label : undefined })
        if (!l) continue
        const n = node(l, k.intentId), phase = rows(l.plan.phases).find(p => p.phaseId === k.phaseId)
        const opts = k.scope === 'script' ? rows(n?.script?.steps).filter((_, i) => i === k.priority) : rows(k.intentId ? n?.rules : k.scope === 'phase' ? phase?.rules : l.plan.rules).filter(r => r.priority === k.priority)
        if (opts.length === 1 && tactical(rows(k.scope === 'script' ? opts[0]!.checkpoint : opts[0]!.when)).present) hit('tacticalPredicates', 'thenMissTacticalRule', l, key)
      }
      const stage = it?.phaseClass, mesh = il?.mesh, iv = e.intentVerdict, former = node(il, iv?.id)
      if (layers.some(l => l.mesh)) hit('fullCycleIntentMesh', 'meshGeneralInActionStack')
      if (stage) {
        const tag = `intents[id=${it!.id}]`
        hit('intentPhaseClass', 'activeTaggedIntent', il, tag, stage)
        if (mesh) hit('fullCycleIntentMesh', 'activeStage', il, tag, stage)
        if (eqAction && il === win && r?.intent?.id === it!.id) {
          hit('intentPhaseClass', 'taggedIntentRuleAction', il, r.path, stage)
          if (mesh) {
            hit('fullCycleIntentMesh', 'stageLocalRuleAction', il, r.path, stage)
            if (stage === ['opening', 'convert', 'close'][progress] && ++progress === 3) hit('fullCycleIntentMesh', 'sameGameOrderedThreeStageActions', il, r.path)
          }
        }
      }
      if (il && it && e.intent.transition === 'entry') tacticalGuard(rows(it.entry_when), false, il, `intents[id=${it.id}].entry_when`)
      if (il && it && e.intent.transition === 'edge') {
        const from = node(il, e.intent.from), edges = rows(from?.next).filter(x => x.to === it.id), loc = `intents[id=${e.intent.from}].next->${it.id}`
        if (edges.length === 1) tacticalGuard(rows(edges[0]!.condition), false, il, loc)
        if (edges.length && mesh && from?.phaseClass && stage && from.phaseClass !== stage) hit('fullCycleIntentMesh', 'declaredCrossStageEdge', il, loc, `${from.phaseClass}->${stage}`)
      }
      if (il && former && ['success', 'fail', 'interrupt'].includes(iv.verdict)) tacticalGuard(rows(former[`${iv.verdict}_when`]), true, il, `intents[id=${former.id}].${iv.verdict}_when`)
      if (former?.allowEarlyEndForInitiative === true && iv?.verdict === 'success') {
        const loc = `intents[id=${former.id}]`
        hit('initiativeEarlyEnd', 'observedFlaggedSuccess', il, loc)
        const ended = typeof e.stateSignature === 'string' && e.stateSignature.startsWith('{') ? JSON.parse(e.stateSignature).player?.[1 - trace.side]?.declaredEnd : undefined
        if (ended === false) hit('initiativeEarlyEnd', 'flaggedSuccessOpponentStillPlaying', il, loc)
        else if (ended !== true) hit('initiativeEarlyEnd', 'flaggedSuccessOpponentStatusUnknown', il, loc)
      }
      if (select === 'declareEnd' && e.tacticalSolver?.decision === 'initiative' && il && iv?.verdict === 'success' && former?.allowEarlyEndForInitiative === true && e.tacticalSolver.initiative?.layer === il.route && e.tacticalSolver.initiative?.intentId === former.id) hit('initiativeEarlyEnd', 'solverInitiativeCommit', il, `intents[id=${former.id}]`)
      if (layers.some(l => Object.keys(l.fields.handPolicy).length)) {
        hit('handPolicy', 'routedPolicyAction')
        if (Array.isArray(e.decisionView?.hand)) hit('handPolicy', 'policyActionHandVisible')
      }
      // Global policies from both routed layers participate. Only use an intent policy when that slot is observable.
      let target = false, preferred = false
      for (const l of layers) for (const policy of [l.plan.handPolicy, il === l ? it?.handPolicy : null]) for (const key of handKeys) for (const rule of rows(policy?.[key])) {
        if (!(key === 'latePlayMaxRound' ? e.round > rule.round : rule.lastRound === undefined || e.round <= rule.lastRound)) continue
        if (!Array.isArray(e.decisionView?.hand) || !e.decisionView.hand.includes(rule.cardDefId)) continue
        target = true
        if (key === 'preferDiscard' && select === 'elementalTuning' && e.chosen.discardDefId === rule.cardDefId) preferred = true
      }
      if (target) hit('handPolicy', 'observedPolicyTargetInHandWindow')
      if (preferred) hit('handPolicy', 'observedPreferredDiscard')
    }
  }
  report() {
    const n = this.n
    const natural = this.games ? {
      rerollBuckets: ratio(n.rerollBuckets.matchedBucketRule, n.rerollBuckets.routedBucketPolicy),
      onDefeatChooseActive: ratio(n.onDefeatChooseActive.confirmedPolicyPick, n.onDefeatChooseActive.multipleWithRoutedPolicy),
      initiativeEarlyEnd: ratio(n.initiativeEarlyEnd.solverInitiativeCommit, n.initiativeEarlyEnd.observedFlaggedSuccess),
      intentPhaseClass: { ...ratio(n.intentPhaseClass.taggedIntentRuleAction, n.intentPhaseClass.activeTaggedIntent), interpretation: 'selected local action while tagged; label itself is non-executable' },
      fullCycleIntentMesh: ratio(n.fullCycleIntentMesh.stageLocalRuleAction, n.fullCycleIntentMesh.meshGeneralInActionStack),
      handPolicy: { hits: null, denominator: n.handPolicy.routedPolicyAction, rate: null, visibleTarget: ratio(n.handPolicy.observedPolicyTargetInHandWindow, n.handPolicy.policyActionHandVisible), reason: 'no pre-filter legal slate or tie-break winner without handPolicy' },
      tacticalPredicates: ratio(n.tacticalPredicates.winningRuleRequiresTacticalTruth, n.tacticalPredicates.withPredicatesInStack),
    } : null
    return { verifiedGames: this.games, decisions: this.decisions, features: this.games ? n : null, ratios: this.games ? {
      rerollBuckets: ratio(n.rerollBuckets.matchedBucketRule, n.rerollBuckets.routedBucketPolicy),
      onDefeatChooseActive: ratio(n.onDefeatChooseActive.confirmedPolicyPick, n.onDefeatChooseActive.multipleWithRoutedPolicy),
      handPolicyVisibleTarget: ratio(n.handPolicy.observedPolicyTargetInHandWindow, n.handPolicy.policyActionHandVisible),
      phaseTaggedLocalAction: ratio(n.intentPhaseClass.taggedIntentRuleAction, n.intentPhaseClass.activeTaggedIntent),
      meshLocalAction: ratio(n.fullCycleIntentMesh.stageLocalRuleAction, n.fullCycleIntentMesh.meshGeneralInActionStack),
      tacticalRuleRequiresTruth: ratio(n.tacticalPredicates.winningRuleRequiresTacticalTruth, n.tacticalPredicates.withPredicatesInStack),
      initiativeCommitPerFlaggedSuccess: ratio(n.initiativeEarlyEnd.solverInitiativeCommit, n.initiativeEarlyEnd.observedFlaggedSuccess),
    } : null, natural, predicateFamilies: this.games ? Object.fromEntries(Object.entries(this.familyCounts).map(([f,v]) => [f, { ...v, localChangeRate: ratio(v.changed,v.compared), requiredPerRouted: ratio(v.required,v.inStack) }])) : null,
      replacementOff: { ...this.replacementControl, rate: ratio(this.replacementControl.changed,this.replacementControl.compared).rate },
      sameRollBucketChange: this.games ? ratio(n.rerollBuckets.differentRerollFaces,n.rerollBuckets.comparableSameRule) : null, controlWitnesses: this.witnesses,
      detail: this.details, exactLayerCounts: this.byOwner, examples: this.examples, counterfactualActionChanges: null }
  }
  merge(m: Meters) {
    this.games += m.games
    this.replacementControl.compared += m.replacementControl.compared; this.replacementControl.changed += m.replacementControl.changed
    for (const [k,v] of Object.entries(m.replacementControl.pairs)) inc(this.replacementControl.pairs,k,v)
    for (const f of families) for (const k of ['inStack','winning','required','transition','compared','changed'] as const) this.familyCounts[f]![k] += m.familyCounts[f]![k]
    for (const [k,v] of Object.entries(m.witnesses)) this.witnesses[k] ??= v
    for (const [k, v] of Object.entries(m.decisions)) inc(this.decisions, k, v)
    for (const [k, v] of Object.entries(m.bucketByRow)) inc(this.bucketByRow, k, v)
    for (const [k, v] of Object.entries(m.byOwner)) inc(this.byOwner, k, v)
    for (const f of ROUTE_A_PLAN_FEATURES) for (const [k, n] of Object.entries(m.n[f])) inc(this.n[f], k, n)
    for (const [k, n] of Object.entries(m.details)) inc(this.details, k, n)
    for (const [k, v] of Object.entries(m.examples)) this.examples[k] ??= v
  }
}

function candidateFiles(dir: string): { file: string, g: number, origin: string }[] {
  const result: { file: string, g: number, origin: string }[] = []
  function add(base: string, re: RegExp, g: number, origin: string) {
    for (const name of names(base, re, false)) result.push({ file: join(base, name), g, origin })
  }
  const a = join(dir, 'g0/proposal'), b = join(dir, 'g1/proposal')
  for (const slot of names(a, /^candidate-\d+(?:-retry\d+)?$/, true)) add(join(a, slot), /^portfolio\.g0i\d+\.json$/, 0, 'author')
  for (const slot of names(b, /^ne-\d+$/, true)) for (const op of names(join(b, slot), /^(?:mutate|crossover)(?:-retry\d+)?$/, true)) {
    const base = join(b, slot, op)
    if (op.startsWith('mutate')) add(base, /^portfolio\.r\d+\.json$/, 1, 'mutate')
    else for (const child of names(base, /^g1-ne\d+-crossover-[\da-f]+$/, true)) add(join(base, child), /^portfolio\.g1-ne\d+\.json$/, 1, 'crossover')
  }
  return result
}
// Compare recorded path only against independently discovered artifacts; never follow it.
function references(ref: unknown, arm: string, file: string) {
  if (typeof ref !== 'string') return false
  const path = ref.replaceAll('\\', '/')
  return !path.split('/').includes('..') && (path === file || path === `${arm}/${file}` || path.endsWith(`/${arm}/${file}`))
}
function verifyGame(t: J, row: J, p: Portfolio, deck: string, opp: string, pool: string) {
  const g = p.layers[0]!, s = p.layers.find(x => x.deck === opp), active = s ?? g
  need(t.version === 'PlanTraceV1' && [0, 1].includes(row.planSide) && row.planSide === t.side && t.seed === row.seed && Number.isSafeInteger(t.seed), 'trace/summary seed or seat mismatch')
  need(row.seedPool?.poolId === pool && t.seedPool?.poolId === pool && t.seedPool?.pool === (pool[0] === 'E' ? 'evidence' : 'rating') && t.deckCodes?.[t.side] === deck && t.deckCodes?.[1 - t.side] === opp && t.gameVersion === g.plan.context.gameVersion, 'trace pool/deck/version mismatch')
  need(t.summary?.decisionCounts?.total === t.entries?.length && row.total === t.entries?.length && row.rounds === t.summary?.rounds && row.ruleMatched === t.summary?.decisionCounts?.ruleMatched, 'incomplete trace or mismatched batch counts')
  need(t.planId === g.id && t.portfolioId === p.id && t.executedPlanId === active.id && t.routing === (s?.route ?? 'general-only') && t.executedLayer === (s ? 'single' : 'general'), 'trace did not run the expected portfolio/layer')
  need(Array.isArray(t.entries) && t.entries.length > 0 && t.entries.every((e: J, i: number) => obj(e) && e.seq === i && ['action', 'rerollDice', 'chooseActive', 'switchHands', 'selectCard'].includes(e.method)), 'missing or nonsequential trace entries')
  return s ? [s, g] : [g]
}
function analyzeArm(root: string, arm: string, fixture: boolean) {
  const dir = join(root, arm), rel = (p: string) => slash(relative(dir, p))
  const manifest = optional(join(dir, 'inputs/manifest.json'))
  const unavailable = (why: string) => ({ arm, status: 'N/A', reason: why,
    cohorts: Object.fromEntries(['author', 'neChildren', 'parentPoolG0', 'parentPoolG1', 'finalPublishedGeneral', 'finalPublishedSingles'].map(k => [k, NA(why)])), execution: null })
  if (!manifest) return unavailable('arm manifest not present')
  const cfg: J = manifest
  need(cfg.arm === arm && Number.isInteger(cfg.rounds) && (fixture ? [1, 2].includes(cfg.rounds) : cfg.rounds === 1) && cfg.population?.neRounds >= 1, 'not the expected Route A configuration')
  need(arm === arms[0] ? cfg.runConfig == null : cfg.runConfig?.turnSolver?.enabled === false && cfg.runConfig.executionPolicy === undefined && Array.isArray(cfg.runConfig.planFeatures) && [...cfg.runConfig.planFeatures].sort().join() === [...ROUTE_A_PLAN_FEATURES].join(), 'capability/solver configuration mismatch')
  const issues: { artifact: string, reason: string }[] = []
  function attempt<T>(p: string, f: () => T) { try { return f() } catch (e) { issues.push({ artifact: rel(p), reason: reason(e) }); return undefined } }
  const summaryFile = join(dir, 'training-summary.json'), summary = attempt(summaryFile, () => optional(summaryFile))
  const cp = [0, 1, ...(cfg.rounds === 2 ? [2] : [])].map(g => { const f = join(dir, `checkpoint-g${g}.json`); return attempt(f, () => { const c = optional(f); if (c) need(c.generation === g && isId(c.behaviorId) && isId(c.ratedHash), 'invalid checkpoint'); return c }) })
  const events: J[] = [], h = join(dir, 'history'), hnames = names(h, /^event-\d{5}\.json$/, false)
  let ledgerReliable = true
  for (const [i, name] of hnames.entries()) {
    const event = attempt(join(h, name), () => { need(Number(name.slice(6, 11)) === i + 1, 'gap in event sequence'); return read(join(h, name)) })
    if (event) events.push(event); else ledgerReliable = false
  }
  // Summary is another producer-written history snapshot; do not count it as additional candidates.
  const historyKey = (e: J) => [e.generation, e.origin, e.candidateId].join(':')
  let history = events, historySource = 'history/event-*'
  if (Array.isArray(summary?.history?.events)) {
    const recorded = rows(summary.history.events)
    if (events.length && ledgerReliable && events.filter(e => e.kind === 'lineage').map(historyKey).join() !== recorded.filter(e => e.kind === 'lineage').map(historyKey).join()) {
      ledgerReliable = false; issues.push({ artifact: 'training-summary.json', reason: 'lineage differs from immutable event files' })
    } else if (!events.length) { history = recorded; historySource = 'training-summary.history.events' }
  }
  const errors = history.filter(e => e.kind === 'error').map(e => ({ generation: e.generation, stage: e.stage, code: e.code, candidateId: e.candidateId }))
  const lineage = history.filter(e => e.kind === 'lineage' && ((e.generation === 0 && e.origin === 'author') || (e.generation === 1 && ['crossover', 'mutate'].includes(e.origin))))
  const finals = new Map<string, Portfolio>(), usable = new Map<string, Portfolio>(), ambiguous = new Set<string>()
  for (const c of candidateFiles(dir)) attempt(c.file, () => {
    const p = loadPortfolio(dir, c.file, cfg)
    if (p.layers.length !== 1 || !lineage.some(e => e.origin === c.origin && e.generation === c.g && e.candidateId === p.hash)) return // excludes actor debris, rejected drafts and duplicate/no-op retries
    // Distinct plan IDs can share behaviorId (e.g. prose-only retries). Only the admitted copy can resolve trace rule keys.
    if (finals.has(p.hash) && finals.get(p.hash)!.id !== p.id) { ambiguous.add(p.hash); throw new Error('ambiguous copies of one lineage identity') }
    if (!finals.has(p.hash)) finals.set(p.hash, p)
  })
  for (const [id, p] of finals) if (ledgerReliable && !ambiguous.has(id)) usable.set(id, p)
  const fromIds = (ids: string[], known: boolean, why: string, status?: string) => {
    if (!known || !ledgerReliable) return NA(ledgerReliable ? why : 'incomplete/inconsistent lineage')
    const missing = unique(ids.filter(id => !usable.has(id)))
    if (missing.length) return { ...NA('unresolved admitted behaviorId(s)'), expectedIds: ids, missing }
    return { ...cohort(unique(ids).map(id => usable.get(id)!.layers[0]!), status), behaviorIds: unique(ids) }
  }
  function originGroup(g: number) {
    const ids = lineage.filter(e => e.generation === g).map(e => e.candidateId)
    const completed = !!cp[g] || errors.some(e => e.code === 'g0-extinct' && g === 0)
    return fromIds(ids, history.length > 0 && (ids.length > 0 || completed), `no admitted lineage or completed G${g} boundary`, completed ? 'observed' : 'partial: ledger prefix only')
  }
  function poolGroup(g: number) {
    const gen = rows(summary?.generations).filter(r => r.generation === g)
    if (gen.length !== 1 || !Array.isArray(gen[0]!.parentPool) || !gen[0]!.parentPool.length) return NA(`no explicit training-summary.generations[G${g}].parentPool; champion is not the pool`)
    return fromIds(gen[0]!.parentPool, true, 'parent pool unavailable')
  }
  const last = cfg.rounds, pubFile = join(dir, `g${last}/singles/portfolio.g${last}s.json`), pubCp = cp[last]
  let published: Portfolio | undefined
  if (pubCp?.ratedPhase === 'published') published = attempt(pubFile, () => {
    const p = loadPortfolio(dir, pubFile, cfg)
    need(p.layers.length > 1 && p.generalId === pubCp.behaviorId && p.hash === pubCp.ratedHash && references(pubCp.ratedPath, arm, p.path) && references(pubCp.ratedPortfolio, arm, p.path), 'published checkpoint hash or path mismatch')
    if (summary) need(summary.published?.behaviorId === p.hash && references(summary.published?.portfolio, arm, p.path), 'summary/checkpoint publication disagreement')
    return p
  })
  const pubNa = NA('no verified rated publication; partial singles/drafts are not published layers')
  const cohorts = { author: originGroup(0), neChildren: originGroup(1), parentPoolG0: poolGroup(0), parentPoolG1: poolGroup(1),
    finalPublishedGeneral: published ? cohort(published.layers.slice(0, 1)) : pubNa, finalPublishedSingles: published ? cohort(published.layers.slice(1)) : pubNa }

  const total = new Meters(), stages: Record<string, Meters> = {}, coverage: J[] = []
  const train = rows(cfg.evolutionOpponents).flatMap(g => rows(g.opponents)), pub = rows(cfg.publicOpponents)
  const seenQC = new Set<string>()
  const childRuns = new Map<string, Meters>()
  function batch(base: string, p: Portfolio, g: number, phase: string, opp: J) {
    const pool = (phase === 'rating' ? 'V' : 'E') + g, report = join(base, 'summary.json'), record: J = { batch: rel(base), behaviorId: p.hash, expectedGames: null, verifiedGames: null }
    coverage.push(record)
    const summary = attempt(report, () => { const s = read(report); need(s.planId === p.layers[0]!.id && s.seedPool?.poolId === pool && s.games > 0 && Array.isArray(s.perGame) && s.perGame.length === s.games, 'incomplete/wrong batch summary'); return s })
    if (!summary) return
    record.expectedGames = summary.games
    const local = join(base, 'portfolio.side0.json')
    const verified = attempt(local, () => {
      const r = read(local), singles = p.layers.slice(1), actual = r.resolved?.singles
      need(r.portfolioId === p.id && r.resolved?.generalId === p.layers[0]!.id && obj(actual) && Object.keys(actual).length === singles.length && singles.every(s => actual[s.route.slice(7)]?.planId === s.id && actual[s.route.slice(7)]?.opponentDeckCode === s.deck), 'batch candidate-role resolved portfolio differs from expected artifact')
      need(r.routing === (singles.find(s => s.deck === opp.deckCode)?.route ?? 'general-only'), 'batch route differs from expected')
      return true
    })
    if (!verified) return
    const m = new Meters(), batchKeys = new Set<string>(), gameDirs = new Set<string>()
    for (const row of rows(summary.perGame)) {
      if (typeof row.gameDir !== 'string' || !/^game-\d+$/.test(row.gameDir) || gameDirs.has(row.gameDir)) { issues.push({ artifact: rel(report), reason: 'invalid/reused gameDir' }); return }
      gameDirs.add(row.gameDir)
      const f = join(base, row.gameDir, 'plan_trace.json'), ok = attempt(f, () => {
        const t = read(f), layers = verifyGame(t, row, p, cfg.deckCode, opp.deckCode, pool)
        const key = [g, p.hash, opp.id, row.seed, row.planSide].join(':')
        need(!batchKeys.has(key) && (!['quick', 'confirm'].includes(phase) || !seenQC.has(key)), 'duplicate seat/seed in batch or Q/C increment')
        batchKeys.add(key); m.observe(t, layers, rel(f)); return true
      })
      if (!ok) return // atomic batch: invalid / missing game is not an extra zero
    }
    if (m.games !== summary.games) { issues.push({ artifact: rel(report), reason: 'missing game rows' }); return }
    if (['quick', 'confirm'].includes(phase)) for (const k of batchKeys) seenQC.add(k)
    record.verifiedGames = m.games
    if (g === 1 && p.layers.length === 1 && lineage.some(e => e.generation === 1 && e.candidateId === p.hash)) {
      const child = childRuns.get(p.hash) ?? new Meters(); child.merge(m); childRuns.set(p.hash, child)
    }
    const key = `G${g}.${phase}`; (stages[key] ??= new Meters()).merge(m); total.merge(m)
  }
  for (const g of [0, 1]) {
    const base = join(dir, `g${g}/candidates`)
    for (const id of names(base, /^[\da-f]{64}$/, true)) {
      const p = usable.get(id); if (!p) { issues.push({ artifact: rel(join(base, id)), reason: 'no verified lineage-to-portfolio join' }); continue }
      for (const [phase, folder, prefix, roster] of [ ['quick', 'quick', 'quick-train', train], ['confirm', 'confirm', 'confirm-train', train], ['publicRefs', 'public-refs', 'public-train', pub] ] as const) {
        for (const opp of roster) {
          need(/^[\w.-]+$/.test(opp.id), 'invalid opponent ID')
          const loc = join(base, id, folder, `${prefix}-${opp.id}`)
          if (checked(loc)?.isDirectory()) batch(loc, p, g, phase, opp)
        }
      }
    }
  }
  for (const [g, c] of cp.entries()) {
    if (!c) continue
    const p = c.ratedPhase === 'published' && g === last ? published : usable.get(c.behaviorId)
    if (!p || p.hash !== c.ratedHash || !references(c.ratedPath, arm, p.path)) { issues.push({ artifact: `checkpoint-g${g}.json`, reason: 'no verified rated portfolio for rating traces' }); continue }
    for (const [prefix, roster] of [['rating-train', train], ['rating-public', pub]] as const) for (const opp of roster) {
      need(/^[\w.-]+$/.test(opp.id), 'invalid opponent ID')
      batch(join(dir, `g${g}/rating/${prefix}-${opp.id}`), p, g, 'rating', opp)
    }
  }
  // A missing whole directory cannot be detected by walking existing batches. Cross-check
  // logged evaluations; C history includes Q, the on-disk confirm is the increment only.
  for (const e of history.filter(e => e.kind === 'evaluated' && [0, 1].includes(e.generation) && ['quick', 'confirm'].includes(e.phase))) {
    const prefix = `g${e.generation}/candidates/${e.candidateId}/`, phases = e.phase === 'quick' ? ['quick'] : ['quick', 'confirm']
    const verified = coverage.filter(r => phases.some(phase => r.batch.startsWith(prefix + phase + '/'))).reduce((n, r) => n + (r.verifiedGames ?? 0), 0)
    if (verified !== e.games) issues.push({ artifact: prefix, reason: `logged ${e.phase} ${e.games} games, ${verified} verified` })
  }
  const trainingSummary = summary ? 'present' : 'N/A'
  return { arm, status: summary && published && !issues.length ? 'observed' : 'partial', trainingSummary, historySource, declaredFeatures: cfg.runConfig?.planFeatures ?? [], solverEnabled: false,
    generationScope: { author: 0, ne: 1, me: null, finalPublicationGeneration: last, fixtureOnlyExtraGeneration: fixture && last !== 1 },
    checkpoints: cp.map((c, generation) => c ? { generation, ratedPhase: c.ratedPhase, generalBehaviorId: c.behaviorId, ratedHash: c.ratedHash } : { generation, status: 'N/A' }),
    failureEvents: errors, lineage: lineage.map(e => ({ id: e.candidateId, generation: e.generation, origin: e.origin, parents: e.parentBehaviorIds, manifest: usable.get(e.candidateId)?.path ?? null })),
    bucketInheritance: lineage.filter(e => e.generation === 1).map(e => {
      const child = usable.get(e.candidateId), ids = e.parentBehaviorIds, run = childRuns.get(e.candidateId)
      if (!child || !Array.isArray(ids) || ids.length !== (e.origin === 'crossover' ? 2 : 1) || !ids.every(id => usable.has(id))) return { id: e.candidateId, status: 'N/A', reason: 'unverified child/parents' }
      const parents = ids.map((id: string) => usable.get(id)!) as Portfolio[]
      return { id: e.candidateId, origin: e.origin, plan: child.layers[0]!.path, parents: parents.map(p => ({behaviorId: p.hash, plan: p.layers[0]!.path})),
        ...bucketLineage(child.layers[0]!.plan, parents.map(p => p.layers[0]!.plan)),
        childOnlyGeneral: run ? { verifiedGames: run.games, ...run.n.rerollBuckets, matchesByRule: run.bucketByRow, rate: ratio(run.n.rerollBuckets.matchedBucketRule,run.n.rerollBuckets.routedBucketPolicy), witnesses: run.witnesses, example: run.examples['rerollBuckets.matchedBucketRule'] ?? null } : null }
    }),
    cohorts, execution: { ...total.report(), byStage: Object.fromEntries(cp.flatMap((_, g) => (g < 2 ? ['quick', 'confirm', 'publicRefs', 'rating'] : ['rating']).map(phase => {
      const key = `G${g}.${phase}`; return [key, stages[key]?.report() ?? { verifiedGames: null, features: null, reason: 'no verified batch in this stage' }]
    }))), batches: coverage }, issues }
}
export function parseOptions(args: string[]) {
  let root = paid('01'), out: string | undefined, fixture = false, run: '01' | '02' | undefined, stopped = false
  while (args.length) {
    const flag = args.shift()
    if (flag === '--both-arms-stopped' && !stopped) { stopped = true; continue }
    const value = args.shift(); need(value && !value.startsWith('--'), 'option needs value')
    if (flag === '--run' && !fixture && !run) {
      need(value === '01' || value === '02', 'only exact paid light 01 or 02'); run = value; root = paid(run)
    } else if (flag === '--fixture' && !run && !fixture) {
      fixture = true; root = resolve(value)
      need(dirname(root) === join(repo, 'output') && /^v4-route-a-smoke-[\w-]+$/.test(basename(root)), 'only an existing repository loopback smoke directory can override the paid root')
    } else if (flag === '--out' && !out) {
      out = resolve(value)
      need(/\.json$/i.test(basename(out)) && !out.split(sep).some(p => /^(?:\.env(?:\.|$)|H_v4)/i.test(p)), '--out needs a new independent .json file')
      need(dirname(out) === repo, '--out must be a new file in the repository root')
      const parent = realpathSync(dirname(out))
      need(![join(repo, 'output'), join(repo, 'packages/gi-agent/output')].some(r => beneath(r, parent)) && !parent.split(sep).some(p => /^(?:\.env(?:\.|$)|H_v4)/i.test(p)), '--out cannot be under a run tree or forbidden directory')
      need(!lstatSync(out, { throwIfNoEntry: false }), '--out already exists')
    } else throw new Error('unknown/repeated option: ' + flag)
  }
  need(run !== '02' || stopped, '02 requires explicit confirmation that both arms have stopped (--both-arms-stopped)')
  return { root, fixture, out }
}
function main(args: string[]) {
  if (args.length === 1 && args[0] === '--help') { console.log('Usage: pnpm exec gnx packages/gi-agent/scripts/ops/v4-route-a-light-adoption.ts [--out <NEW-root-file.json>] [--run 01|02 | --fixture <repo/output/v4-route-a-smoke-NAME>] [--both-arms-stopped (required for 02)]'); return }
  const { root, fixture, out } = parseOptions(args)
  need(checked(root)?.isDirectory(), 'run root not found (not created)')
  const result = { schema: 'v4-route-a-light-adoption/2', root: slash(relative(repo, root)), mode: fixture ? 'loopback fixture only' : 'light paid artifacts only',
    scope: 'G0 author, G1 NE (never ME); G0/G1 retained General pools, final rated General + Singles. Only primary plan_trace in completed E/V batches; no opponent traces, no held-out data. Counts describe observed games, not sample-independent effects.',
    counting: 'Within each cohort a General candidate is a unique admitted behaviorId. Published layers are distinct bound routes. Cohorts overlap: do not sum their denominators. Null = unavailable, zero = zero in the stated observations. Same-roll control removes buckets only on the winning rule (same die multiset and minKeep). Predicate controls compare only decidable one-point consequences of forcing that family false in the winning rule guard; frozen active slots, phase and slate, not an ablation of whole games or all family occurrences. 0/0 is not a measured 0%. Inheritance uses semantic equality ignoring reason, not model provenance.',
    definitions: limits, arms: arms.map(arm => analyzeArm(root, arm, fixture)) }
  const json = JSON.stringify(result, null, 2) + '\n'
  if (out) writeFileSync(out, json, { flag: 'wx', mode: 0o600 }); else process.stdout.write(json)
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { main(process.argv.slice(2)) } catch (e) { console.error(reason(e)); process.exitCode = 1 }
}
