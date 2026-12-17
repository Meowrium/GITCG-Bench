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

import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_ASSETS_MANAGER } from '@gi-tcg/assets-manager'
const deckCode = 'BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB'
const opponentCode = 'AnDgyQkMApCw24gOCJCA6Z0OCaDQ6rMOC9Aw9rgPC9CA/rsQCyGwC7wQC7HAD8cQDPAA'
import type { GamePlanV1 } from '../game-plan-v1.js'
import { computePlanId } from '../validate.js'
import { repairPortfolioOnce } from './reflect-strict-repair.js'
import type { LlmCallOptions } from './llm.js'

const roots: string[] = []
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})
const load = async (path: string) => JSON.parse(await readFile(path, 'utf8'))
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'strict-repair-test-'))
  roots.push(root)
  const plan: GamePlanV1 = {
    version: 'GamePlanV1', planId: '', parentPlanId: null, createdAt: '2026-11-06T00:00:00Z', author: 'manual',
    context: { gameVersion: 'v4.0.0', deckCode, opponent: { kind: 'unknown_deck' } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 4, confidence: 0.2, keyThreats: ['secret-threat'] },
    opening: { chooseActive: [{ characterDefId: DEFAULT_ASSETS_MANAGER.decode(deckCode).characters[0]!, reason: 'open' }], mulligan: [], reroll: [] }, phases: [],
    rules: [{ priority: 50, when: [{ field: 'self.active.satied', op: '==', value: true }], then: { action_case: 'useSkill' }, reason: 'secret-evidence' }], fallback: { policy: 'baseline' },
  }
  plan.planId = computePlanId(plan)
  for (const name of ['parent', 'candidate']) {
    const dir = join(root, name)
    await mkdir(dir)
    const single = structuredClone(plan)
    single.context.opponent = { kind: 'known_deck', deckCode: opponentCode }
    single.planId = computePlanId(single)
    if (name === 'candidate') {
      single.parentPlanId = single.planId
      single.rules[0]!.when = [{ field: 'self.active.satiated', op: '==', value: true }]
      single.rules[0]!.reason += '-otherwise-changed'
      single.planId = computePlanId(single)
    }
    await writeFile(join(dir, 'g.json'), JSON.stringify(plan))
    await writeFile(join(dir, 's.json'), JSON.stringify(single))
    await writeFile(join(dir, 'm.json'), JSON.stringify({ version: 'PlanPortfolioV1', generalPlan: 'g.json', singles: [{ label: 'private-label', opponentDeckCode: opponentCode, planRef: 's.json' }] }))
  }
  return { candidateManifest: join(root, 'candidate/m.json'), parentManifest: join(root, 'parent/m.json'), outDir: join(root, 'repair'), round: 4,
    issues: [`single:private-label.rules[0].when[0].field: secret-issue at ${root}`], model: 'mock-model', maxTokens: 82, timeoutMs: 3000 }
}

describe('reflect-improvement P0 targeted correction', () => {
it('sends only a projected leaf, preserves other edits and IDs, never manufactures a harness final', async () => {
  const f = await fixture()
  const transport = vi.fn(async (o: LlmCallOptions) => {
    expect(o).toMatchObject({ model: f.model, timeoutMs: 3000, maxTokens: 82, singleRequest: true, visibleContentOnly: true })
    expect(JSON.stringify(o)).not.toMatch(/private-|secret-|strict-repair-test/)
    expect(JSON.parse(o.user!)).toEqual([{ layer: 1, path: 'rules[0].when[0].field', current: 'self.active.satiated', parentAtSamePath: 'self.active.satied', allowed: ['self.active.satied'] }])
    return { model: f.model, content: '{"choices":[0]}', usage: { prompt_tokens: 117, completion_tokens: 15 } }
  })
  const output = await repairPortfolioOnce(f, transport)
  expect(await readFile(output, 'utf8')).toBe(await readFile(join(f.outDir, 'portfolio.r4.json'), 'utf8'))
  const manifest = await load(output)
  expect(await readdir(f.outDir)).not.toContain('reflect.harness.json')
  const g = await load(join(f.outDir, manifest.generalPlan))
  const s = await load(join(f.outDir, manifest.singles[0].planRef!))
  const original = await load(join(f.candidateManifest, '../s.json'))
  const parent = await load(join(f.parentManifest, '../s.json'))
  expect(s).toEqual({ ...original, rules: [{ ...original.rules[0], when: parent.rules[0].when }], planId: computePlanId(s), parentPlanId: parent.planId, derivedFromPlanId: original.planId })
  expect(g).toEqual(await load(join(f.candidateManifest, '../g.json')))
  expect(manifest.lineage).toEqual({ generalId: g.planId, singles: { 'private-label': s.planId } })
  expect(await load(join(f.outDir, 'repair-usage.json'))).toEqual({ status: 'candidate-written', requests: 1, inputTokens: 117, outputTokens: 15 })
  await expect(repairPortfolioOnce(f, transport)).rejects.toThrow()
  expect(transport).toHaveBeenCalledTimes(1)
})

it.each(['priority', 'reason', '__proto__.field'])('refuses non-leaf or protected issue %s before a request', async leaf => {
  const f = await fixture()
  const call = vi.fn()
  await expect(repairPortfolioOnce({ ...f, issues: [`general.rules[0].${leaf}: invalid`] }, call)).rejects.toThrow(/unsupported/)
  expect(call).not.toHaveBeenCalled()
  expect(await load(join(f.outDir, 'repair-usage.json'))).toMatchObject({ status: 'rejected', requests: 0 })
})

it('refuses a valid editable path falsely reported as invalid', async () => {
  const f = await fixture()
  const call = vi.fn()
  await expect(repairPortfolioOnce({ ...f, issues: ['general.rules[0].when[0].value: invalid'] }, call)).rejects.toThrow(/current strict failures/)
  expect(call).not.toHaveBeenCalled()
})

it('rejects out-of-list edits without another turn or a manifest', async () => {
  const f = await fixture()
  const call = vi.fn(async () => ({ model: 'mock', content: '{"choices":[999]}' }))
  await expect(repairPortfolioOnce(f, call)).rejects.toThrow(/outside allowlist/)
  expect(call).toHaveBeenCalledTimes(1)
  expect(await readdir(f.outDir)).toEqual(expect.not.arrayContaining(['portfolio.json']))
})

it('rechecks an in-range but still invalid correction and does not land it or retry', async () => {
  const f = await fixture()
  const singlePath = join(f.candidateManifest, '../s.json')
  const s = await load(singlePath)
  s.rules[0].when = [{ field: 'self.active.satied', op: '<', value: true }]
  s.planId = computePlanId(s)
  await writeFile(singlePath, JSON.stringify(s))
  const call = vi.fn(async (o: LlmCallOptions) => ({
    model: 'mock', content: JSON.stringify({ choices: [JSON.parse(o.user!)[0].allowed.indexOf('>')] }),
  }))
  await expect(repairPortfolioOnce({ ...f, issues: ['singles[0].rules[0].when[0].op: boolean fields support == and != only'] }, call)).rejects.toThrow(/still fails strict validation/)
  expect(call).toHaveBeenCalledTimes(1)
  expect(await readdir(f.outDir)).not.toContain('portfolio.json')
})

it('abandons a stalled responder without retry or a manifest', async () => {
  const f = await fixture()
  const call = vi.fn(() => new Promise<never>(() => {}))
  await expect(repairPortfolioOnce({ ...f, timeoutMs: 10 }, call)).rejects.toThrow(/timed out/)
  expect(call).toHaveBeenCalledTimes(1)
  expect(await readdir(f.outDir)).not.toContain('portfolio.json')
})

it('dispatches one authorized, timeout-bound request even on transient failure; unknown usage stays null', async () => {
  const f = await fixture()
  vi.stubEnv('OPENAI_BASE_URL', 'https://example.invalid')
  vi.stubEnv('OPENAI_API_KEY', 'test-placeholder')
  vi.stubEnv('OPENAI_MODEL', f.model)
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(init.redirect).toBe('error')
    expect(JSON.parse(init.body as string)).toMatchObject({ model: f.model, max_tokens: 82 })
    return new Response('temporarily unavailable', { status: 503 })
  })
  vi.stubGlobal('fetch', fetch)
  await expect(repairPortfolioOnce(f)).rejects.toThrow()
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(await load(join(f.outDir, 'repair-usage.json'))).toEqual({ status: 'rejected', requests: 1, inputTokens: null, outputTokens: null })
})
})
