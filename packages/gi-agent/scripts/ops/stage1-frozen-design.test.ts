// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from 'vitest'
import { ARMS, checkInputs, launchMode, MOCK, OPPONENTS, pairedResults, type ScoreRow } from './stage1-frozen-design.js'

const grid = (): ScoreRow[] => ARMS.flatMap(arm => OPPONENTS.flatMap(opponent => MOCK.flatMap(seed => [0, 1].map(seat => ({ arm, opponent, seed, seat, score: seat })))))
describe('frozen increment preregistration', () => {
  it('matches the published bytes and checks all raw and derived streams without games', async () => {
    const check = await checkInputs()
    expect(check.evidence).toHaveLength(8)
    expect(check.developmentRating).toHaveLength(16)
    expect(check.mockOnly).toHaveLength(2)
  })
  it('only accepts exact, capped authorization; mock has no endpoint option', () => {
    const hash = 'b'.repeat(64)
    expect(launchMode([]).mode).toBe('dry-run')
    expect(launchMode(['--mock']).mode).toBe('mock')
    expect(launchMode(['--execute', '--max-cny', '10', '--approve', hash]).mode).toBe('execute')
    for (const bad of [[], ['--approve', hash], ['--max-cny', '11', '--approve', hash], ['--max-cny', '10', '--approve', hash.slice(1)]]) expect(() => launchMode(['--execute', ...bad])).toThrow()
    expect(() => launchMode(['--mock', '--endpoint', 'nowhere'])).toThrow()
  })
  it('averages seats then opponents and clusters uncertainty by common raw seed', () => {
    const rows = grid()
    for (const r of rows) if (r.arm === 'stage1-patch' && r.seed === MOCK[0] && r.opponent === 'mirror') r.score = 1
    const report = pairedResults(rows, MOCK)
    expect(report.primary.deltas).toEqual([0.125, 0])
    expect(report.primary.paired95).toEqual([0, 0.125])
    expect(report.perOpponent.mirror.delta).toBe(0.25)
    expect(report.versusFrozenMirror['stage1-patch'].deltaFromHalf).toBe(0.25)
    expect(report.versusFrozenMirror['v3-patch'].deltaFromHalf).toBe(0)
  })
  it('rejects missing, duplicate and non-outcome cells instead of scoring them', () => {
    const rows = grid()
    expect(() => pairedResults(rows.slice(1), MOCK)).toThrow()
    expect(() => pairedResults([rows[1], ...rows.slice(1)], MOCK)).toThrow()
    expect(() => pairedResults([{ ...rows[0], score: NaN }, ...rows.slice(1)], MOCK)).toThrow()
  })
})
