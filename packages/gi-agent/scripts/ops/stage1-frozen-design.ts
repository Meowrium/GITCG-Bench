// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

import '@gi-tcg/core/builder'
import { deriveGameSeeds } from '@gi-tcg/core'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { assertSeedPoolsV1 } from '../../src/runtime/plan-oneshot/seed-pools.js'
import { devSeedsOf, FORBIDDEN_SEED_NAMESPACES, FROZEN_COMBO, FROZEN_SOURCE_ROOT, REFERENCE_OPPONENTS, WARMUP_SEEDS } from './v4-turn-solver-pairing.js'

export const PKG = resolve(import.meta.dirname, '../..')
export const FROZEN = join(PKG, FROZEN_COMBO.dir, FROZEN_COMBO.portfolio.path)
export const INVENTORY = 'output/stage1-frozen-inventory-01'
export const PAID = 'output/stage1-frozen-paid-01'
export const REG = 'output/stage1-frozen-registration-01'
export const ARMS = ['v3-patch', 'stage1-patch'] as const
export type Arm = typeof ARMS[number]
export const OPPONENTS = ['train', 'pub-a', 'pub-b', 'mirror'] as const
export type Opponent = typeof OPPONENTS[number]
const pool = (first: number, n: number) => Array.from({ length: n }, (_, i) => first + i)
export const EVIDENCE = pool(1_800_000_001, 8)
export const RATING = pool(1_810_000_001, 16)
export const MOCK = pool(1_820_000_001, 2)
export const POLICY = {
  rounds: 1, maxOps: 4, maxCallsPerArm: 2, maxOutputTokens: 65536, temperature: 0.2, modelSeed: 20261210,
  thinking: true, reasoningEffort: 'max', timeoutMs: 1_200_000,
  endpoint: 'https://api.deepseek.com', model: 'deepseek-flash', maxCny: 10,
  pricing: { inputCnyPerMillionTokens: 2, cachedInputCnyPerMillionTokens: 0.04, outputCnyPerMillionTokens: 8 },
  maxRepairFeedbackBytes: 1024,
} as const
export const json = (x: unknown) => JSON.stringify(x, null, 2) + '\n'
export const sha = (x: string | Buffer) => createHash('sha256').update(x).digest('hex')
export const save = (path: string, value: unknown) => writeFile(path, json(value), { flag: 'wx' })
export const load = async (path: string) => JSON.parse(await readFile(path, 'utf8'))

export async function checkInputs() {
  for (const f of [FROZEN_COMBO.portfolio, FROZEN_COMBO.general, ...FROZEN_COMBO.singles]) {
    assert.equal(sha(await readFile(join(PKG, FROZEN_COMBO.dir, f.path))), f.sha256, f.path)
  }
  for (const o of REFERENCE_OPPONENTS) assert.equal(sha(await readFile(join(PKG, o.planPath))), o.planSha256, o.id)
  const historical = assertSeedPoolsV1(await load(join(PKG, FROZEN_SOURCE_ROOT, 'seed-pools.json')))
  const prior = new Set([...historical.pools.flatMap(p => p.rawSeeds), ...devSeedsOf(), ...WARMUP_SEEDS])
  // Compare to the complete previously registered light and full E/V allocations (not results).
  for (const [base, rounds, count] of [[1_700_000_001, 1, 16], [1_710_000_001, 3, 24]]) {
    for (let b = 0; b <= rounds + 1; b++) for (const s of pool(base + 1024 * b, count)) prior.add(s)
  }
  const streams = (s: number) => {
    const { dice, shuffle, search, policy } = deriveGameSeeds(s).seeds
    return [dice, search, ...shuffle, ...policy]
  }
  const used = new Set([...prior].flatMap(streams))
  for (const s of [...EVIDENCE, ...RATING, ...MOCK]) {
    assert.ok(!prior.has(s) && !FORBIDDEN_SEED_NAMESPACES.some(p => s >= p.first && s <= p.last), 'raw seed collision')
    prior.add(s)
    for (const value of streams(s)) {
      assert.ok(!used.has(value), 'derived seed collision')
      used.add(value)
    }
  }
  return { checkedRawAndDerived: true, evidence: EVIDENCE, developmentRating: RATING, mockOnly: MOCK }
}

export interface ScoreRow { arm: Arm; opponent: Opponent; seed: number; seat: number; score: number }
const mean = (x: number[]) => x.reduce((a, b) => a + b, 0) / x.length
function interval(x: number[]) {
  let state = 20261210
  const next = () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 2 ** 32 }
  const boot = Array.from({ length: 10000 }, () => mean(x.map(() => x[Math.floor(next() * x.length)]!))).sort((a, b) => a - b)
  return [boot[249], boot[9749]]
}

export function pairedResults(rows: ScoreRow[], seeds: number[]) {
  assert.ok(seeds.length && new Set(seeds).size === seeds.length)
  assert.equal(rows.length, ARMS.length * OPPONENTS.length * seeds.length * 2)
  const outcomes = new Map<string, number>()
  for (const r of rows) {
    assert.ok(ARMS.includes(r.arm) && OPPONENTS.includes(r.opponent) && seeds.includes(r.seed) && [0, 1].includes(r.seat) && [0, 0.5, 1].includes(r.score))
    const k = [r.arm, r.opponent, r.seed, r.seat].join('|')
    assert.ok(!outcomes.has(k), `duplicate cell ${k}`)
    outcomes.set(k, r.score)
  }
  const bySeed = (a: Arm, opponents: readonly Opponent[]) => seeds.map(s => mean(opponents.flatMap(o => [0, 1].map(i => outcomes.get([a, o, s, i].join('|'))!))))
  const compare = (opponents: readonly Opponent[]) => {
    const [v3, stage1] = ARMS.map(a => bySeed(a, opponents))
    const deltas = stage1.map((v, i) => v - v3[i])
    return { gamesPerArm: opponents.length * seeds.length * 2, rawSeedClusters: seeds.length, v3Score: mean(v3), stage1Score: mean(stage1), delta: mean(deltas), paired95: interval(deltas), deltas }
  }
  return { primary: compare(OPPONENTS), perOpponent: Object.fromEntries(OPPONENTS.map(o => [o, compare([o])])),
    versusFrozenMirror: Object.fromEntries(ARMS.map(a => {
      const differences = bySeed(a, ['mirror']).map(v => v - 0.5)
      return [a, { deltaFromHalf: mean(differences), paired95: interval(differences) }]
    })) }
}

export function launchMode(args: string[]) {
  if (args.length === 0 || (args.length === 1 && args[0] === '--dry-run')) return { mode: 'dry-run' } as const
  if (args.length === 1 && args[0] === '--mock') return { mode: 'mock' } as const
  if (args.length === 5 && args[0] === '--execute' && args[1] === '--max-cny' && args[2] === String(POLICY.maxCny) && args[3] === '--approve' && /^[0-9a-f]{64}$/.test(args[4])) return { mode: 'execute', approval: args[4] } as const
  throw new Error('expected --dry-run, --mock, or --execute --max-cny 10 --approve <full registration sha256>')
}
