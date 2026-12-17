// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict'
import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { extractJson } from '../../src/runtime/plan-oneshot/cli/llm.js'
import { v3ConfigRunIdentityOf, type V3ConfigV1 } from '../../src/runtime/plan-oneshot/evolution/v3-config.js'
import { behaviorIdOf } from '../../src/runtime/plan-oneshot/evolution/v4-behavior-id.js'
import { createV3PopulationOperators, generalLayerIssues, normalizeV3PopArtifactPlan, V3OperatorError, type V3OperatorParent } from '../../src/runtime/plan-oneshot/evolution/v3-population-operators.js'
import { computePlanId } from '../../src/runtime/plan-oneshot/validate.js'
import { v4StageGateIssues } from '../../src/runtime/plan-oneshot/v4-stage-gate.js'
import type { GamePlanV2 } from '../../src/runtime/plan-oneshot/game-plan-v2.js'

const pkg = resolve(import.meta.dirname, '../..')
const arms = ['v3-me-mental', 'v4-me-mental'] as const
type Arm = typeof arms[number]
type Batch = '01' | '02'
type Role = 'General' | 'Single' | 'crossover'
type Dict = Record<string, any>
const roles: Role[] = ['General', 'Single', 'crossover']
const count = (xs: string[]) => Object.fromEntries([...new Set(xs)].sort().map(k => [k, xs.filter(x => x === k).length]))
const ratio = (n: number, d: number) => ({ n, d, value: d ? n / d : null })

// Each component is checked before access. No glob, artifact-supplied path or directory recursion.
function safe(rel: string) {
  let p = pkg
  for (const part of rel.split('/')) {
    assert(/^[\w.-]+$/.test(part) && !/^\.|^H_v4/i.test(part), 'unexpected path component')
    p = join(p, part)
    const s = lstatSync(p, { throwIfNoEntry: false })
    if (s) assert(!s.isSymbolicLink(), 'refuse linked artifact path')
  }
  return p
}
const isFile = (rel: string) => lstatSync(safe(rel), { throwIfNoEntry: false })?.isFile() === true
const files = (rel: string, re: RegExp) => readdirSync(safe(rel)).filter(n => re.test(n)).sort()
const obj = (rel: string): Dict => JSON.parse(readFileSync(safe(rel), 'utf8'))

// Scan JSON byte boundaries. Decode only named top-level fields. Opaque string bodies,
// including private reasoning, are skipped, not decoded, parsed, printed or copied.
export function project(buf: Buffer, allowed: readonly string[], start = 0, end = buf.length): Dict {
  const result: Dict = Object.create(null)
  let i = start
  const ws = () => { while (i < end && buf[i]! <= 32) i++ }
  const stringEnd = () => {
    assert(buf[i++] === 34, 'expected JSON string')
    while (i < end) {
      const q = buf.indexOf(34, i)
      assert(q >= 0 && q < end, 'unterminated JSON string')
      let p = q
      while (p > i && buf[p - 1] === 92) p--
      i = q + 1
      if ((q - p) % 2 === 0) return
    }
    assert.fail('missing closing quote')
  }
  const valueEnd = () => {
    let depth = 0
    while (i < end) {
      const c = buf[i]!
      if (c === 34) { stringEnd(); continue }
      if (c === 123 || c === 91) depth++
      else if (c === 125 || c === 93) { if (!depth) break; depth-- }
      else if (!depth && c === 44) break
      i++
    }
    assert(depth === 0, 'unclosed object member')
  }
  ws(); assert(buf[i++] === 123, 'expected an object'); ws()
  while (i < end && buf[i] !== 125) {
    const a = i
    stringEnd()
    const key: string = JSON.parse(buf.toString('utf8', a, i))
    ws(); assert(buf[i++] === 58, 'expected colon'); ws()
    const b = i
    valueEnd()
    if (allowed.includes(key)) {
      assert(!Object.hasOwn(result, key), 'duplicate projected field')
      try { result[key] = JSON.parse(buf.toString('utf8', b, i)) } catch { assert.fail('malformed projected field') }
    }
    ws()
    if (buf[i] !== 44) break
    i++; ws()
  }
  assert(buf[i++] === 125, 'expected closing brace'); ws(); assert(i === end, 'trailing data')
  return result
}

function transcript(rel: string, role: Role) {
  const buf = readFileSync(safe(rel))
  const rows: Dict[] = []
  for (let a = 0; a < buf.length;) {
    let b = buf.indexOf(10, a)
    if (b < 0) b = buf.length
    const row = project(buf, ['turn', 'command', 'feedback', 'responseEvents', 'finishReason'], a, b)
    assert(Number.isInteger(row.turn) && row.turn >= 1, 'bad turn')
    // On author protocol failure the attempted action may be absent from command.
    // Do not open raw if the provider supplied no visible response.
    if (role === 'crossover' || (role === 'General' && ['draft', 'final'].includes(row.command)) || (row.command == null && !(row.responseEvents ?? []).includes('empty_response'))) {
      row.raw = project(buf, ['raw'], a, b).raw
    }
    rows.push(row); a = b + 1
  }
  assert(rows.length > 0, 'empty transcript')
  return rows
}

type Evaluation = { action: string, candidate: boolean, status: string, accepted: boolean, hardValid: boolean, tags: string[], reachedPlanCheck?: boolean, offlineStage?: { missingLabels: number, intents: number, issues: number } }
const outcome = (action: string, candidate: boolean, status: string, tags: string[] = []): Evaluation => ({
  action, candidate, status, accepted: status === 'accepted', hardValid: ['accepted', 'lint', 'closing-check'].includes(status), tags,
})
const authorActions = ['route_compare', 'draft', 'final', 'request_modules', 'sandbox']
function attempted(row: Dict) {
  const cmd = typeof row.command === 'string' ? row.command.split(' ')[0] : null
  if (cmd && authorActions.includes(cmd)) return cmd
  if (typeof row.raw !== 'string') return 'unrecognized'
  try {
    const x = extractJson(row.raw) as Dict | null
    if (x && authorActions.includes(x.action)) return x.action as string
    if (x && (x.plan || x.version === 'GamePlanV2')) return 'candidate-envelope'
  } catch { /* A broken reply is not assumed to be a candidate. */ }
  const m = /^(?:```(?:json)?\s*)?\s*\{\s*"action"\s*:\s*"(draft|final|route_compare)"/.exec(row.raw.trimStart())
  return m?.[1] ?? 'unrecognized'
}
export function author(row: Dict): Evaluation {
  const action = attempted(row)
  const cand = ['draft', 'final', 'candidate-envelope'].includes(action)
  let f: string = row.feedback ?? ''
  const events: string[] = row.responseEvents ?? []
  const tags: string[] = []
  if (events.includes('successful_salvage')) {
    tags.push('salvaged')
    f = f.replace(/^\(protocol error auto-salvaged:[^\n]*\)\s*/, '')
  }
  const status = (() => {
    if (events.includes('provider_refusal')) return 'provider-refusal'
    if (events.includes('empty_response')) return 'empty-response'
    if (events.includes('command_protocol_error') || events.includes('json_parse_failure') || f.startsWith('Protocol error:')) {
      const misplaced = /^Protocol error: structure mismatch: ([\w, ]+) appear at the action level/.exec(f)?.[1]?.split(', ')
      if (misplaced?.includes('fallback')) tags.push('fallback-at-action-level')
      if (misplaced?.includes('intents')) tags.push('intents-at-action-level')
      if (events.includes('json_parse_failure')) return 'json-parse'
      return 'command-protocol'
    }
    if (events.includes('command_exception')) return 'internal-error'
    if (/^(?:draft|final) passed validation but the static lint gate/.test(f)) return 'lint'
    if (/^final passed validation but failed the closing check/.test(f)) return 'closing-check'
    if (/^(?:draft|final) failed validation/.test(f)) {
      const issues = f.split('\n').filter(line => line.startsWith('- '))
      for (const issue of issues) {
        if (issue.includes('thoughtSummary:')) tags.push('public-note')
        if (/every general-layer intent must declare `phaseClass`|the general mesh has no|a non-close intent needs a declared exit/.test(issue)) tags.push('stage-check')
        if (/unknown action_case/.test(issue)) tags.push('unknown-action-case')
        if (/unknown field: anyOf/.test(issue)) tags.push('anyOf-as-field')
        if (/unknown field: self\.dice/.test(issue)) tags.push('self-dice-field')
        if (/strictV2IntentGuards\(G1\)/.test(issue)) tags.push('unguarded-offensive-switch')
        if (/strictV2IntentGuards\(G2\)/.test(issue)) tags.push('normal-attack-shadowing')
        if (/strictV2IntentGuards\(G3\)/.test(issue)) tags.push('no-unconditional-end')
        if (/unknown intent kind: close/.test(issue)) tags.push('close-as-intent-kind')
        if (/can never sit in the support area/.test(issue)) tags.push('event-card-as-support')
        if (/prefer entries must be card defIds/.test(issue)) tags.push('discard-preference-type')
      }
      return 'candidate-validation'
    }
    if (/^(?:route_compare (?:rejected|refused|already accepted)|The first-stage route comparison|Module request not served|request_modules is disabled)/.test(f)) return 'route-check'
    if (/^(?:route_compare accepted|draft passed validation|\(final passed validation\))/.test(f)) return 'accepted'
    if (action === 'request_modules' && /module usage: [1-9]\d*\//.test(f)) return 'accepted'
    return 'unknown'
  })()
  assert(status !== 'unknown', 'unrecognized author feedback; do not infer success from a later final')
  return { ...outcome(action, cand, status, tags), reachedPlanCheck: cand && ['accepted', 'lint', 'candidate-validation', 'closing-check'].includes(status) }
}

// For crossover rows there is no stored feedback. Feed only the recorded visible reply to
// the production static checker with zero repairs, no network, no games and no writes.
function issueTag(issue: string) {
  if (issue.startsWith('thoughtSummary:')) return 'public-note'
  if (/provenance|^(parentA|parentB) 只被点名|本树剥掉 reason/.test(issue)) return 'provenance'
  if (/edge to .+ which is not declared/.test(issue)) return 'edge-target-not-declared'
  if (/entry_priority/.test(issue)) return 'entry-priority'
  if (/^predictions\b/.test(issue)) return 'predictions'
  if (/phaseClass|cross-stage|full-cycle|non-close intent/.test(issue)) return 'stage-check'
  if (/schema 必须/.test(issue)) return 'operator-schema'
  if (/沙盒/.test(issue)) return 'sandbox-refused'
  return 'plan-check'
}
async function cross(row: Dict, parents: V3OperatorParent[], config: V3ConfigV1): Promise<Evaluation> {
  assert(row.command === 'crossover' && typeof row.raw === 'string' && parents.length === 2)
  let calls = 0
  const op = createV3PopulationOperators({ config, strictV3Control: config.arm === 'v3-me-mental', repairs: 0,
    prompts: { crossover: '', insightMapping: '', metaInsight: '' },
    llm: async () => { assert(++calls === 1); return { content: row.raw, finishReason: row.finishReason } },
  })
  let issues: string[] = []
  try {
    const r = await op.crossoverRaw({ parentA: parents[0]!, parentB: parents[1]! })
    const normalized = normalizeV3PopArtifactPlan(r.plan, { createdAt: '2026-01-01T00:00:00Z', context: { deckCode: config.deckCode, gameVersion: config.gameVersion, opponent: { kind: 'unknown_deck' } } })
    issues = generalLayerIssues(normalized, config)
  } catch (e) {
    if (!(e instanceof V3OperatorError)) throw new Error('unexpected offline checker exception')
    if (e.code === 'invalid-json') return outcome('crossover', true, 'operator-json', ['invalid-json'])
    assert(e.code === 'static-check-failed' && e.issues.length > 0, 'unexpected offline operator result')
    issues = [...e.issues]
  }
  assert(calls === 1)
  return outcome('crossover', true, issues.length ? 'operator-static' : 'accepted', issues.map(issueTag))
}

export type Session = { task: string, role: Role, retry: number, source: string, rows: Evaluation[] }
export function summarize(all: Session[]) {
  const tasks = [...new Set(all.map(s => s.task))].map(task => all.filter(s => s.task === task).sort((a, b) => a.retry - b.retry))
  for (const sessions of tasks) sessions.forEach((s, i) => assert(s.retry === i && s.rows.length && s.role === sessions[0]!.role, 'missing session/retry'))
  const firsts = (groups: Session[][]) => {
    // A scheduler retry cannot repair the original task's first-request score. If no
    // candidate was identifiable before restart, disclose both observed and missing.
    const first = groups.map(g => g[0]!.rows[0]!)
    const cand = groups.map(g => g.flatMap(s => s.rows).find(r => r.candidate)).filter(r => r !== undefined)
    const checked = groups.map(g => g.flatMap(s => s.rows).find(r => r.reachedPlanCheck || r.action === 'crossover')).filter(r => r !== undefined)
    const strict = (e: Evaluation) => e.accepted && !e.tags.includes('salvaged')
    return {
      units: first.length, firstActions: count(first.map(r => r.action)),
      firstRequestAccepted: ratio(first.filter(strict).length, first.length),
      firstRequestAcceptedCandidate: ratio(first.filter(r => strict(r) && r.candidate).length, first.length),
      firstCandidateAccepted: ratio(cand.filter(strict).length, cand.length),
      firstCandidateHardValid: ratio(cand.filter(r => r.hardValid && !r.tags.includes('salvaged')).length, cand.length),
      firstCandidateReachingPlanCheckAccepted: ratio(checked.filter(strict).length, checked.length),
      noIdentifiedCandidate: groups.length - cand.length,
    }
  }
  const rows = all.flatMap(s => s.rows)
  const next = all.flatMap(s => s.rows.slice(0, -1).filter(r => !r.accepted))
  const restarts = all.filter(s => s.retry > 0).length
  const charges = next.length + restarts
  return {
    logicalTasks: firsts(tasks), sessions: firsts(all.map(s => [s])),
    offlineStageFailedOnParseablePlans: ratio(rows.filter(r => r.offlineStage && r.offlineStage.issues > 0).length, rows.filter(r => r.offlineStage).length),
    requests: rows.length, statuses: count(rows.map(r => r.status)),
    errorRowsByTag: count(rows.flatMap(r => [...new Set(r.tags)])), diagnosticOccurrences: count(rows.flatMap(r => r.tags)),
    actualInSessionFollowups: next.length, followupsByReason: count(next.map(r => r.status)),
    schedulerRestarts: restarts, extraCorrectionRequestsIncludingRestarts: charges,
    meanWithinSession: ratio(next.length, all.length), meanWithinPerTask: ratio(next.length, tasks.length),
    meanIncludingRestartsPerTask: ratio(charges, tasks.length),
    nonCorrectionRequests: rows.length - charges,
    declinedLastReplyNoInSessionFollowup: all.filter(s => !s.rows.at(-1)!.accepted).length,
  }
}

async function analyze(batch: Batch, arm: Arm) {
  const root = `output/v4-route-a-paid-light-repository-${batch}/${arm}`
  const cfg = obj(`${root}/inputs/manifest.json`) as V3ConfigV1
  assert(cfg.arm === arm && cfg.rounds === 1 && cfg.population?.n0 === 3 && cfg.population.npop === 2 && cfg.population.k === 3, 'not the registered one-generation light design')
  const events = files(`${root}/history`, /^event-\d+\.json$/).map(file => project(readFileSync(safe(`${root}/history/${file}`)), ['kind', 'origin', 'candidateId', 'generation', 'phase', 'score', 'parentBehaviorIds', 'stage', 'code']))
  const parents = new Map<string, V3OperatorParent>()
  const sessions: Session[] = []
  const addAuthor = (task: string, role: 'General' | 'Single', retry: number, dir: string) => {
    const source = `${dir}/draft.json.transcript.jsonl`
    const h = project(readFileSync(safe(`${root}/${dir}/draft.json.harness.json`)), ['reasoningOnly', 'protocolErrors', 'responseEvents', 'turns', 'freeRetries', 'terminatedBy'])
    assert(h.reasoningOnly?.total === 0, 'require proof that no private-only response was substituted before opening raw')
    const rs = transcript(`${root}/${source}`, role)
    assert(!rs.some(r => (r.responseEvents ?? []).includes('empty_response') && r.command != null), 'private-only response is not an auditable visible candidate')
    const rows = rs.map(author)
    if (arm === 'v4-me-mental' && role === 'General') for (const [i, row] of rows.entries()) {
      if (!['draft', 'final'].includes(rs[i]!.command)) continue
      const p = (extractJson(rs[i]!.raw) as Dict)?.plan
      if (!p) continue
      const issues = v4StageGateIssues(p, true)
      row.offlineStage = { missingLabels: issues.filter(x => /must declare `phaseClass`/.test(x.message)).length, intents: p.intents?.length ?? 0, issues: issues.length }
    }
    assert(rows.filter(r => ['command-protocol', 'json-parse'].includes(r.status)).length === h.protocolErrors, 'transcript disagrees with harness protocol count')
    assert(rows.filter(r => r.status === 'command-protocol').length === h.responseEvents.commandProtocolErrors && rows.filter(r => r.status === 'json-parse').length === h.responseEvents.jsonParseFailures, 'wrong rejection category')
    assert(rs.length === h.turns + h.freeRetries, 'missing or duplicate author response')
    const s = { task, role, retry, source, rows, terminatedBy: h.terminatedBy }
    sessions.push(s)
  }
  for (const dir of files(`${root}/g0/proposal`, /^candidate-\d+(?:-retry\d+)?$/)) {
    const [, slot, retry] = /^candidate-(\d+)(?:-retry(\d+))?$/.exec(dir)!
    const base = `g0/proposal/${dir}`
    addAuthor(`general-${slot}`, 'General', +(retry ?? 0), `${base}/stages/general`)
    const file = `${root}/${base}/plans/general.g0i${slot}.json`
    if (isFile(file)) {
      const plan = obj(file) as GamePlanV2
      assert(plan.planId === computePlanId(plan), 'archived parent plan id mismatch')
      const id = behaviorIdOf([{ route: 'general', plan }], v3ConfigRunIdentityOf(cfg))
      parents.set(id, { plan, planId: plan.planId })
    }
  }
  for (const dir of files(`${root}/g1/singles/stages`, /^single-[\w-]+$/)) addAuthor(dir, 'Single', 0, `g1/singles/stages/${dir}`)
  for (const dir of files(`${root}/g1/proposal`, /^ne-\d+$/)) {
    const base = `g1/proposal/${dir}`
    const attempts = files(`${root}/${base}`, /^crossover(?:-retry\d+)?$/)
    assert(attempts.length > 0, 'unexpected non-crossover NE slot')
    const evidence = attempts.map(sub => {
      const p = `${base}/${sub}`
      const landed = files(`${root}/${p}`, /^g1-ne\d+-crossover-[a-f\d]+$/)
      assert(landed.length <= 1)
      const dest = landed.length ? `${p}/${landed[0]}` : p
      return { sub, dest, landed: landed.length > 0 }
    })
    const linked = evidence.flatMap(x => {
      if (!x.landed) return []
      const id = obj(`${root}/${x.dest}/population.operator.json`).behaviorId
      const line = events.find(e => e.kind === 'lineage' && e.origin === 'crossover' && e.candidateId === id)
      return line ? [line.parentBehaviorIds as string[]] : []
    })
    let ids = linked[0]
    const pairSource = ids ? 'accepted-sibling-lineage' : 'g1-parent-quick-rank'
    if (!ids) {
      // With at most three g0 parents and k=3 the third parent, if present, is fixed.
      // Strictly different quick scores prove order without needing win-count tie breaks.
      const q = events.filter(e => e.kind === 'evaluated' && e.generation === 1 && e.phase === 'quick' && parents.has(e.candidateId)).sort((a, b) => b.score - a.score)
      assert(q.length >= 2 && q.length <= 3 && q.every(e => Number.isFinite(e.score)) && new Set(q.map(e => e.score)).size === q.length && new Set(q.map(e => e.candidateId)).size === q.length, 'cannot prove ordered parents of exhausted slot')
      const i = +dir.slice(3)
      ids = [q[i % q.length]!.candidateId, q[(i + 1) % q.length]!.candidateId]
    }
    assert(ids.length === 2 && ids[0] !== ids[1] && ids.every(id => parents.has(id)) && linked.every(pair => pair.join() === ids.join()), 'ordered parents not established')
    for (const { sub, dest, landed } of evidence) {
      const source = `${dest}/operator.transcript.jsonl`
      const rs = transcript(`${root}/${source}`, 'crossover')
      const rows = await Promise.all(rs.map(r => cross(r, ids.map(id => parents.get(id)!), cfg)))
      assert(rows.slice(0, -1).every(r => !r.accepted), 'native check accepted an intermediate reply')
      if (landed) {
        const c = obj(`${root}/${dest}/correction.json`)
        assert(rows.at(-1)!.accepted && c.attempts === rows.length && c.repairs === rows.length - 1, 'offline check disagrees with landed correction counts')
      } else assert(!rows.at(-1)!.accepted, 'failed transcript ended on valid reply: inspect scheduler cause')
      const detail = { task: dir, role: 'crossover' as const, retry: +(sub.split('-retry')[1] ?? 0), source, rows, pairSource, parentPlanIds: ids.map(id => parents.get(id)!.planId) }
      sessions.push(detail)
    }
  }
  const summary = Object.fromEntries([...roles, 'all' as const].map(role => [role, summarize(sessions.filter(s => role === 'all' || s.role === role))]))
  assert(summary.all!.logicalTasks.units === 6, 'unaccounted or missing logical task in registered design')
  return { batch, arm, runId: cfg.runId, summary, sessions }
}

export async function report(bothStopped: boolean) {
  const batches: Batch[] = bothStopped ? ['01', '02'] : ['01']
  const byRun: Awaited<ReturnType<typeof analyze>>[] = []
  for (const batch of batches) for (const arm of arms) byRun.push(await analyze(batch, arm))
  const changes = bothStopped ? arms.map(arm => {
    const [before, after] = byRun.filter(x => x.arm === arm)
    assert(before && after && before.batch === '01' && after.batch === '02')
    return { arm, perRole: Object.fromEntries([...roles, 'all' as const].map(role => {
      const a = before.summary[role]!, b = after.summary[role]!
      const changed = (key: 'statuses' | 'errorRowsByTag') => Object.fromEntries([...new Set([...Object.keys(a[key]), ...Object.keys(b[key])])].sort().map(k => [k, [a[key][k] ?? 0, b[key][k] ?? 0]]))
      return [role, { requestDenominators: [a.requests, b.requests], statusCounts01Then02: changed('statuses'), tagCounts01Then02: changed('errorRowsByTag'),
        firstRequest01Then02: [a.logicalTasks.firstRequestAccepted, b.logicalTasks.firstRequestAccepted], firstCandidate01Then02: [a.logicalTasks.firstCandidateAccepted, b.logicalTasks.firstCandidateAccepted],
        meanExtraIncludingRestarts01Then02: [a.meanIncludingRestartsPerTask, b.meanIncludingRestartsPerTask] }]
    })) }
  }) : []
  return { schema: 'route-a-visible-first-validity/2', definitions: {
    sources: 'Both arms: g0 General, g1 final train Single, g1 NE crossover. No games, costs or pairwise strength comparison. Transcript rows are actual returned requests, not token budgets.',
    firstRequestAccepted: 'First visible response accepted for its own stage (a route_compare is not a draft). Excludes automatic salvage. firstRequestAcceptedCandidate additionally requires substantive candidate submission.',
    firstCandidateAccepted: 'First identifiable attempted draft/final (including a malformed envelope whose intended action can be read) or initial crossover reply: accepted without salvage or additional lint request. Denominator is units with identifiable candidate; missing shown separately.',
    firstCandidateHardValid: 'Same first identifiable submission, but also counts author drafts returned by the harness for lint/closing check (structural validation passed); never counts protocol salvage. This is not a replay of later checks short-circuited by lint.',
    firstCandidateReachingPlanCheckAccepted: 'Sensitivity check: skip author command-envelope and parse failures; count the first draft/final which actually reached plan validation (or the operator initial reply). This is not the primary first-submission result.',
    logicalTasks: 'Collapse scheduler restarts by scheduled slot; initial failure stays a failure. sessions includes the new attempt as a separate unit.',
    requests: 'One count per transcript row. Error tags may overlap; diagnosticOccurrences includes repeated diagnoses on one row. A protocol parse/envelope error is distinct from a correctly parsed route rejected by the route checker.',
    extra: 'Within-session: count the next actual request following a rejection, including a lint rejection; never count a terminal rejection without a next row. Scheduler: add the first request of each new attempt once. Normal route→draft→final or voluntary redrafts are not correction requests.',
    crossover: 'Zero-repair static production checker, recorded visible JSON, same two ordered parents, arm-specific expression and General-layer checks. No raw reply, plan, prompt, feedback or public-note prose in this report.',
    offlineStage: 'Separate diagnostic, not another rejected request: for V4 General, apply the production stage-only checker to each parsed draft/final plan, including replies previously rejected before stage checking. Do not impute hidden plans for protocol failures.',
  }, byRun, changes }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2).filter(s => s !== '--')
  assert(args.length === 1 && ['--01-only', '--both-stopped'].includes(args[0]!), 'provide --01-only or (only after stop confirmation) --both-stopped')
  const both = args[0] === '--both-stopped'
  const data = await report(both)
  const out = safe(`output/v4-route-a-readonly-validity-01-02/validity-${both ? '01-02' : '01'}.json`)
  mkdirSync(dirname(out), { recursive: true })
  writeFileSync(out, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' })
  console.log(relative(pkg, out))
}
