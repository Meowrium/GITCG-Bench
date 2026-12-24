// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { FROZEN_OWN_DECK_CODE, REFERENCE_OPPONENTS } from './v4-turn-solver-pairing.js'
import { tiers, trainingPools, validateLaunch, type Tier } from './v4-route-a.js'
import { preflightV3Comparison } from '../../src/runtime/plan-oneshot/cli/run-plan-evolve-v3.js'
import { parseV3Config, v3GameCostBreakdownOf, v3RoundScheduleOf, v3SeedAccessPlanOf } from '../../src/runtime/plan-oneshot/evolution/v3-config.js'
import { ROUTE_A_PLAN_FEATURES } from '../../src/runtime/plan-oneshot/evolution/v4-behavior-id.js'
import { TURN_SOLVER_DISABLED } from '../../src/runtime/plan-oneshot/evolution/turn-solver-config.js'

const runConfig = { schema: 'v4-runtime-config/1', planFeatures: ROUTE_A_PLAN_FEATURES, turnSolver: TURN_SOLVER_DISABLED }
function fixture(tier: Tier) {
  const t = tiers[tier]
  return { schema: 'plan-evolution-v3/1', arm: 'v3-me-mental', runId: 'a', comparisonGroup: 'test', deckCode: FROZEN_OWN_DECK_CODE, gameVersion: 'v4.0.0', seedPoolsPath: 'pools.json', outDir: 'a', publicOpponents: REFERENCE_OPPONENTS.filter(o => o.id !== 'train'), evolutionOpponents: [{ id: 'water', opponents: REFERENCE_OPPONENTS.filter(o => o.id === 'train') }], metrics: { setPath: 'm.json', metricIds: ['x'] }, models: { author: { model: 'fake' } }, caps: { games: 2304, calls: t.maxCalls, tokens: t.maxTokens }, crn: { gamesPerOpponentPerRound: t.per, seedsFromEvidencePool: true }, rounds: t.rounds, population: { n0: t.n0, npop: t.npop, k: 3, neRounds: 2, meRounds: 1, pcStart: 0.7, pcEnd: 0.5, quickGames: 16, confirmGames: t.confirm } }
}

describe('two-arm expression registration', () => {
  it.each([['full', 4512], ['light', 896]] as const)('%s: prices the actual schedule; E/V only', (tier, total) => {
    const p = trainingPools(tier)
    expect(p.pools.some(p => p.role === 'heldout')).toBe(false)
    const errors: string[] = []
    const s = v3RoundScheduleOf(tiers[tier].rounds, p, errors, true)!
    expect(errors).toEqual([])
    expect(v3SeedAccessPlanOf(s).map(x => x.consumer)).not.toContain('final-analysis')
    expect(v3RoundScheduleOf(tiers[tier].rounds, p, [])).toBeNull()
    // A shape-only heldout sentinel is enough: Route A must reject the role before any access.
    const leaked = { ...p, pools: [...p.pools, { id: 'reserved', role: 'heldout' as const, round: null, rawSeeds: [], derivedSeeds: [], visibleArtifacts: [] }] }
    const leakedErrors: string[] = []
    expect(v3RoundScheduleOf(tiers[tier].rounds, leaked, leakedErrors, true)).toBeNull()
    expect(leakedErrors).toContain('route A training must not include a heldout pool')
    const { config } = parseV3Config(fixture(tier))
    expect(v3GameCostBreakdownOf(config!).total * 2).toBe(total)
  })
  it('requires the precise price and approval rather than treating dry-run as authorization', () => {
    expect(validateLaunch(['--dry-run', '--tier', 'full']).execute).toBe(false)
    for (const tail of [[], ['--max-cny', '45', '--approve', 'a'.repeat(64)], ['--max-cny', '44'], ['--max-cny', '44', '--approve', 'yes']]) expect(() => validateLaunch(['--execute', '--tier', 'full', ...tail])).toThrow()
  })
  it('rejects missing capabilities and solver drift before a model can be opened', () => {
    const f = { ...fixture('light'), arm: 'v4-me-mental' }
    expect(parseV3Config(f).config).toBeNull()
    expect(parseV3Config({ ...f, runConfig }).errors).toEqual([])
    for (const delta of [
      { planFeatures: ['intentPhaseClass'] },
      { planFeatures: [...ROUTE_A_PLAN_FEATURES, 'reflexRules'] },
      { executionPolicy: 'entry-reeval/1' },
      { turnSolver: { ...TURN_SOLVER_DISABLED, enabled: true } },
    ]) expect(parseV3Config({ ...f, runConfig: { ...runConfig, ...delta } }).config).toBeNull()
  })
  it('validates both registered arms and rejects V4 in the control, old registrations, nested outputs and unequal CRN', async () => {
    const root = await mkdtemp(join(tmpdir(), 'route-a-fixture-'))
    try {
      const base = fixture('full')
      const alt = { ...base, arm: 'v4-me-mental', runId: 'b', outDir: 'b', runConfig }
      const file = (p: string, data: unknown) => writeFile(join(root, p), JSON.stringify(data))
      const reg = (schema: string) => file('comparison', { schema, manifests: ['a.json', 'b.json'] })
      const check = () => preflightV3Comparison(join(root, 'comparison'), parseV3Config(base).config!, root, trainingPools('full'))
      await file('a.json', base)
      await file('b.json', alt)
      await reg('v4-route-a-comparison/1')
      expect((await check()).schema).toBe('v4-route-a-freeze/1')
      await file('a.json', { ...base, runConfig })
      await expect(check()).rejects.toThrow(/unmodified V3/)
      await file('a.json', base)
      await file('b.json', { ...alt, outDir: 'a/b' })
      await expect(check()).rejects.toThrow(/overlap/)
      await file('b.json', { ...alt, crn: { ...alt.crn, gamesPerOpponentPerRound: 16 } })
      await expect(check()).rejects.toThrow(/crn/i)
      await file('b.json', { ...alt, crn: { ...alt.crn, gamesPerOpponentPerRound: 2 } })
      await expect(check()).rejects.toThrow(/two raw seeds/)
      await reg('v3-comparison/1')
      await expect(check()).rejects.toThrow(/four/)
    } finally { await rm(root, { recursive: true, force: true }) }
  })
})
