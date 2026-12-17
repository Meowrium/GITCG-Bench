// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { author, project, report, summarize, type Session } from './v4-route-a-first-validity.js'

const yes = (command: string, feedback: string) => author({ command, feedback })
const route = yes('route_compare', 'route_compare accepted')
const final = yes('final', '(final passed validation)')
const lint = yes('draft', 'draft passed validation but the static lint gate requested another revision')
const rejected = author({ command: null, raw: '{"action":"draft","plan":{},"fallback":[]}', responseEvents: ['command_protocol_error'], feedback: 'Protocol error: structure mismatch: fallback appear at the action level' })
const s = (task: string, retry: number, rows: Session['rows']): Session => ({ role: 'General', source: 'synthetic', task, retry, rows })

describe('visible-only first response and request denominators', () => {
  it('projects outer names only, including after escaped delimiters in ignored fields', () => {
    const b = Buffer.from(JSON.stringify({ reasoning: 'fake delimiter \\" , "raw": "decoy"', usage: [{ turn: 9 }], raw: '{"a":",}"}', turn: 1, extra: 'ignored' }))
    expect(project(b, ['turn', 'raw'])).toEqual({ turn: 1, raw: '{"a":",}"}' })
    expect(() => project(Buffer.from('{"turn":1,"turn":2}'), ['turn'])).toThrow('duplicate')
  })
  it('does not classify successful route instructions as a draft or validation error', () => {
    const r = yes('route_compare', 'route_compare accepted\n- intents[0].phaseClass: no opening intent; future draft must include it')
    const m = summarize([s('a', 0, [r, lint, final])])
    expect(r.tags).toEqual([])
    expect(m.logicalTasks.firstRequestAccepted.n).toBe(1)
    expect(m.logicalTasks.firstRequestAcceptedCandidate.n).toBe(0)
    expect(m.logicalTasks.firstCandidateAccepted.n).toBe(0)
    expect(m.logicalTasks.firstCandidateHardValid.n).toBe(1)
    expect(m.actualInSessionFollowups).toBe(1)
    expect(m.followupsByReason).toEqual({ lint: 1 })
  })
  it('counts the first malformed candidate, not just the first parsed draft or landed session', () => {
    const m = summarize([s('a', 0, [route, rejected]), s('a', 1, [route, final])])
    expect(rejected.action).toBe('draft')
    expect(rejected.tags).toEqual(['fallback-at-action-level'])
    expect(m.logicalTasks.firstCandidateAccepted).toEqual({ n: 0, d: 1, value: 0 })
    expect(m.sessions.firstCandidateAccepted).toEqual({ n: 1, d: 2, value: 0.5 })
    expect(m.actualInSessionFollowups).toBe(0)
    expect(m.meanIncludingRestartsPerTask).toEqual({ n: 1, d: 1, value: 1 })
    expect(m.declinedLastReplyNoInSessionFollowup).toBe(1)
  })
  it('does not create followup requests without a later response or invent an unobserved candidate', () => {
    const m = summarize([s('a', 0, [yes('route_compare', 'route_compare rejected: schema')])])
    expect(m.logicalTasks.firstCandidateAccepted).toEqual({ n: 0, d: 0, value: null })
    expect(m.logicalTasks.noIdentifiedCandidate).toBe(1)
    expect(m.meanIncludingRestartsPerTask.n).toBe(0)
    expect(() => summarize([s('a', 1, [final])])).toThrow()
    expect(() => author({ command: 'draft', feedback: 'unrecognized' })).toThrow()
  })
})

// Both archives were explicitly confirmed stopped. In a fresh checkout the untracked
// runs are optional; the synthetic denominator and projection tests do not need them.
const restored = ['01', '02'].every(x => existsSync(resolve(import.meta.dirname, `../../output/v4-route-a-paid-light-repository-${x}/v4-me-mental/g1/singles/stages/single-train/draft.json.harness.json`)))
it.skipIf(!restored)('checks both frozen arms in both batches against independent denominators and observed return paths', async () => {
  const r = await report(true)
  const facts = r.byRun.map(run => {
    const m = run.summary.all!
    return [m.requests, m.logicalTasks.units, m.sessions.units, m.logicalTasks.firstRequestAccepted.n,
      m.logicalTasks.firstCandidateAccepted.n, m.logicalTasks.firstCandidateHardValid.n, m.actualInSessionFollowups,
      m.schedulerRestarts, m.statuses['command-protocol'] ?? 0, m.statuses['json-parse'] ?? 0, m.statuses.lint ?? 0, m.statuses['operator-static'] ?? 0]
  })
  expect(facts).toEqual([[32,6,7,4,0,2,15,1,1,3,4,4],[33,6,7,3,1,2,18,1,4,1,5,3],[32,6,8,5,1,3,16,2,7,0,5,4],[30,6,6,6,2,3,16,0,0,1,6,0]])
  const g1 = r.byRun[1]!.summary.General!, g2 = r.byRun[3]!.summary.General!
  expect([g1.offlineStageFailedOnParseablePlans.n, g1.offlineStageFailedOnParseablePlans.d]).toEqual([0,15])
  expect([g2.offlineStageFailedOnParseablePlans.n, g2.offlineStageFailedOnParseablePlans.d]).toEqual([4,19])
  expect(g2.errorRowsByTag['stage-check']).toBe(2)
  expect(r.byRun[2]!.summary.crossover!.errorRowsByTag['edge-target-not-declared']).toBe(1)
  expect(r.byRun[2]!.summary.General!.errorRowsByTag['fallback-at-action-level']).toBe(7)
  for (const run of r.byRun) for (const role of ['General', 'Single']) expect(run.summary[role]!.logicalTasks.firstCandidateAccepted.n).toBe(0)
  expect(JSON.stringify(r)).not.toMatch(/"(?:reasoning|reasoningContent|thoughtSummary|raw|feedback|plan|messages|prompt)"\s*:/)
}, 60000)
