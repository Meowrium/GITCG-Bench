// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program. If not, see <http://www.gnu.org/licenses/>.

import "@gi-tcg/core/builder"
import { deriveGameSeeds } from "@gi-tcg/core"
import { createHash } from "node:crypto"
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { join, relative, resolve, sep } from "node:path"
import { pathToFileURL } from "node:url"
import { evolveV3 } from "../../src/runtime/plan-oneshot/cli/run-plan-evolve-v3.js"
import { assertSeedPoolsV1, type SeedPoolV1 } from "../../src/runtime/plan-oneshot/seed-pools.js"
import { parseV3Config, v3GameCostBreakdownOf } from "../../src/runtime/plan-oneshot/evolution/v3-config.js"
import { TURN_SOLVER_DISABLED } from "../../src/runtime/plan-oneshot/evolution/turn-solver-config.js"
import { behaviorIdOf, v3BaselineBehaviorIdOf, ROUTE_A_PLAN_FEATURES } from "../../src/runtime/plan-oneshot/evolution/v4-behavior-id.js"
import { DEV_SEED_POOL, FORBIDDEN_SEED_NAMESPACES, FROZEN_COMBO, FROZEN_SOURCE_ROOT, REFERENCE_OPPONENTS, WARMUP_SEEDS } from "./v4-turn-solver-pairing.js"

export const tiers = {
  light: { rounds: 1, per: 8, n0: 3, npop: 2, confirm: 32, maxCalls: 90, maxTokens: 12_000_000, maxCny: 10, base: 1_700_000_001 },
  full: { rounds: 3, per: 32, n0: 4, npop: 3, confirm: 48, maxCalls: 180, maxTokens: 24_000_000, maxCny: 22, base: 1_710_000_001 },
} as const
export type Tier = keyof typeof tiers
const pkg = resolve(import.meta.dirname, '../..')
const arms = ['v3-me-mental', 'v4-me-mental'] as const
const json = (x: unknown) => JSON.stringify(x, null, 2) + '\n'
const hash = (x: Buffer | string) => createHash('sha256').update(x).digest('hex')
const readJson = async (p: string) => JSON.parse(await readFile(p, 'utf8'))
export function trainingPools(tier: Tier) {
  const t = tiers[tier]
  const n = t.confirm / 2
  const pool = (role: 'evidence' | 'rating', round: number, block: number): SeedPoolV1 => {
    const rawSeeds = Array.from({ length: n }, (_, i) => t.base + 1024 * block + i)
    for (const s of rawSeeds) if (FORBIDDEN_SEED_NAMESPACES.some(({ first, last }) => s >= first && s <= last) || (s >= DEV_SEED_POOL.base && s < DEV_SEED_POOL.base + DEV_SEED_POOL.size) || WARMUP_SEEDS.includes(s)) throw new Error('reused development seed')
    return { id: `${role === 'evidence' ? 'E' : 'V'}${round}`, role, round, rawSeeds, derivedSeeds: rawSeeds.map(s => deriveGameSeeds(s)), visibleArtifacts: role === 'rating' ? [] : ['evidence'] }
  }
  const pools: SeedPoolV1[] = []
  for (let r = 0; r <= t.rounds; r++) pools.push(pool('evidence', r, r), pool('rating', r, r + 1))
  const rotation = Array.from({ length: t.rounds }, (_, i) => ({ round: i + 1, evidencePoolId: `E${i+1}`, ratingPoolId: `V${i}` }))
  return assertSeedPoolsV1({ schema: 'seed-pools/1', deriveVersion: 1, frozenAt: '2026-12-09T10:32:34.000Z', pools, rotation })
}

// Repeated preflight may verify an existing file but never replace it.
async function publish(path: string, data: string) {
  try { await writeFile(path, data, { flag: 'wx' }) }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    if (await readFile(path, 'utf8') !== data) throw new Error(`registered bytes differ: ${path}`)
  }
}
export async function prepareRouteA(tier: Tier) {
  const t = tiers[tier]
  const group = `route-a-20261209-${tier}`
  // New registration/output only. Keep the shared group (operator RNG) and E/V seeds for the diagnostic retest.
  const revision = tier === 'light' ? 'light-repository-02' : tier
  const dest = `output/v4-route-a-registration/${revision}`
  const outRoot = `output/v4-route-a-paid-${revision}`
  if (tier === 'light' && process.env.GI_TCG_AUTHOR_ASSETS !== 'repository') throw new Error('light retry requires GI_TCG_AUTHOR_ASSETS=repository for preflight and both arms')
  const abs = (name: string) => join(pkg, dest, name)
  await mkdir(abs(''), { recursive: true })
  const write = (name: string, x: unknown) => publish(abs(name), json(x))
  const template = await readJson(join(pkg, FROZEN_SOURCE_ROOT, 'manifests/v3-me-mental.json'))
  const policy = { maxCny: t.maxCny, allowedEndpointHosts: ['api.deepseek.com'], allowedModels: ['deepseek-flash'], pricing: { 'deepseek-flash': { inputCnyPerMillionTokens: 2, cachedInputCnyPerMillionTokens: 0.04, outputCnyPerMillionTokens: 8 } } }
  const runConfig = { schema: 'v4-runtime-config/1', planFeatures: ROUTE_A_PLAN_FEATURES, turnSolver: TURN_SOLVER_DISABLED }
  const pools = trainingPools(tier)
  // Read only the *historical V3* registration, never a new held-out pool. Compare
  // all six engine streams as well as raw seed IDs, across tiers and prior pools.
  const previous = assertSeedPoolsV1(await readJson(join(pkg, FROZEN_SOURCE_ROOT, 'seed-pools.json')))
  const oldSeeds = new Set(previous.pools.flatMap(p => [...p.rawSeeds]))
  for (let n = 0; n < DEV_SEED_POOL.size; n++) oldSeeds.add(DEV_SEED_POOL.base + n)
  for (const s of WARMUP_SEEDS) oldSeeds.add(s)
  for (const p of trainingPools(tier === 'light' ? 'full' : 'light').pools) for (const s of p.rawSeeds) oldSeeds.add(s)
  const streams = (raw: number) => {
    const { dice, search, shuffle, policy } = deriveGameSeeds(raw).seeds
    return [dice, search, ...shuffle, ...policy]
  }
  const oldStreams = new Set([...oldSeeds].flatMap(streams))
  const newSeeds = new Set(pools.pools.flatMap(p => [...p.rawSeeds]))
  for (const s of newSeeds) if (oldSeeds.has(s) || streams(s).some(x => oldStreams.has(x))) throw new Error('prior or cross-tier raw/derived seed collision')
  const seedAudit = { historicalV3PoolCount: previous.pools.length, uniqueTrainingSeeds: newSeeds.size, comparisonRawSeeds: oldSeeds.size, rawCollisions: 0, derivedCollisions: 0 }
  await write('pools.json', pools)
  await write('policy.json', policy)
  const metricPath = `${FROZEN_SOURCE_ROOT}/metric-set.json`
  const metricSha = hash(await readFile(join(pkg, metricPath)))
  let assetRegistration
  if (tier === 'light') {
    const { v3OwnDeckFaces } = await import('../../src/runtime/plan-oneshot/cli/run-plan-author.js')
    const decks = [template.deckCode, ...new Set(REFERENCE_OPPONENTS.map(o => o.deckCode))]
    const faceHashes = await Promise.all(decks.map(async deckCode => ({ deckCode, sha256: hash(await v3OwnDeckFaces(deckCode, template.gameVersion)) })))
    if (faceHashes[0]?.sha256 !== 'd85534574e760d9931239111b84975f751dd6890f019bc1a2274af783084ef5f') throw new Error('own repository card faces changed since the approved diagnosis')
    assetRegistration = { GI_TCG_AUTHOR_ASSETS: 'repository', gameVersion: template.gameVersion, outRoot, arms, faceHashes }
    await write('assets.json', assetRegistration)
  }
  const manifests = []
  for (const arm of arms) {
    const data = {
      ...template,
      runId: `${group}-${arm}`, arm, comparisonGroup: group, rounds: t.rounds,
      seedPoolsPath: `${dest}/pools.json`, outDir: `${outRoot}/${arm}`,
      publicOpponents: REFERENCE_OPPONENTS.filter(x => x.id !== 'train'),
      evolutionOpponents: [{ id: 'train-group', opponents: REFERENCE_OPPONENTS.filter(x => x.id === 'train') }],
      crn: { ...template.crn, gamesPerOpponentPerRound: t.per },
      population: { ...template.population, n0: t.n0, npop: t.npop, confirmGames: t.confirm },
      metrics: { ...template.metrics, setPath: metricPath, setSha256: metricSha },
      notes: 'Route A. Common population random stream and E/V paired seats. No final-analysis pool.',
      ...(arm === 'v4-me-mental' ? { runConfig } : {}),
    }
    const parsed = parseV3Config(data)
    if (!parsed.config) throw new Error(parsed.errors.join('\n'))
    const games = v3GameCostBreakdownOf(parsed.config).total
    data.caps = { games: tier === 'full' ? 2304 : games, calls: t.maxCalls, tokens: t.maxTokens }
    manifests.push(`${dest}/${arm}.json`)
    await write(`${arm}.json`, data)
  }
  await write('comparison.json', { schema: 'v4-route-a-comparison/1', manifests })
  const comparisonManifest = abs('comparison.json')
  const options = manifests.map(p => ({ configPath: join(pkg, p), comparisonManifest, workspaceRoot: pkg, costPolicy: abs('policy.json'), execute: false }))
  const checks = []
  for (const opt of options) {
    const res = await evolveV3(opt)
    if (res.executed || !res.preflight?.gameCostUpperBound) throw new Error('unexpected preflight result')
    checks.push(res.preflight)
  }
  const upper = checks[0]!.gameCostUpperBound!.total
  if (checks[1]!.gameCostUpperBound!.total !== upper || checks[1]!.comparisonSha256 !== checks[0]!.comparisonSha256) throw new Error('mismatched comparison budget or registration')
  // Compare both identities on exactly the same frozen General, not on unobserved future champions.
  for (const f of [FROZEN_COMBO.portfolio, FROZEN_COMBO.general, ...FROZEN_COMBO.singles]) {
    if (hash(await readFile(join(pkg, FROZEN_COMBO.dir, f.path))) !== f.sha256) throw new Error(`strong opponent bytes changed: ${f.path}`)
  }
  const layers = [{ route: 'general', plan: await readJson(join(pkg, FROZEN_COMBO.dir, FROZEN_COMBO.general.path)) }]
  const v4 = parseV3Config(await readJson(abs('v4-me-mental.json'))).config!.runConfig!
  const probeIds = [v3BaselineBehaviorIdOf(layers), behaviorIdOf(layers, v4)]
  if (probeIds[0] === probeIds[1] || v4.turnSolver.enabled) throw new Error('behavior isolation failed')
  const priceBasis = { historicalSettledCny: 7.173428, historicalGames: 1936 }
  const searchGate = {
    enabled: true,
    triggers: { lethal_line: true, under_threat: true, end_decision: false, tree_fallback: true },
    ismcts: { determinizations: 8, simulations: 64, timeBudgetMs: 250 },
  }
  const quote = {
    ...(assetRegistration ? { assetRegistration } : {}),
    tier, checks, probeIds, seedAudit, priceBasis, maxScheduledGames: upper * 2,
    estimatedTotalCny: +(priceBasis.historicalSettledCny * upper * 2 / priceBasis.historicalGames).toFixed(6),
    hardCny: 2 * t.maxCny, policy,
    strongEvaluation: {
      status: 'separate-approval-after-final-publication', includedInEvolutionGames: false, seedPool: null,
      gameVersion: template.gameVersion, deckCode: template.deckCode, portfolio: FROZEN_COMBO,
      opponents: [{ id: 'v3-published', searchGate: false }, { id: 'v3-published-search', searchGate }],
      plannedGamesPerArm: 2 * t.per, turnSolver: 'off-for-both-arms',
    },
    gamesPlayed: 0, modelRequests: 0,
  }
  // Bind the executable plan code and all model instructions, not just the JSON configs.
  // Old receipts remain readable under their original names after any source change.
  const planRoot = 'src/runtime/plan-oneshot'
  const sources = [ 'scripts/ops/v4-route-a.ts', ...((await readdir(join(pkg, planRoot), { recursive: true, withFileTypes: true }))
    .filter(e => e.isFile() && /\.(ts|md)$/.test(e.name) && !e.name.endsWith('.test.ts'))
    .map(e => relative(pkg, join(e.parentPath, e.name)).split(sep).join('/'))) ].sort()
  const files = await Promise.all(sources.map(async path => ({ path, sha256: hash(await readFile(join(pkg, path))) })))
  const sourceHash = hash(json(files))
  const approval = hash(json({ quote, sourceHash }))
  await write(`sources-${sourceHash}.json`, files)
  await write(`preflight-${approval}.json`, { ...quote, sourceHash, approval })
  return { quote, approval, options }
}
export function validateLaunch(argv: string[]) {
  const [mode, flag, tier, ...tail] = argv
  if ((mode !== '--dry-run' && mode !== '--execute') || flag !== '--tier' || (tier !== 'light' && tier !== 'full')) throw new Error('use --dry-run --tier light|full, or --execute --tier ... --max-cny ... --approve ...')
  if (mode === '--dry-run' ? tail.length !== 0 : tail.length !== 4 || tail[0] !== '--max-cny' || tail[1] !== String(tiers[tier].maxCny * 2) || tail[2] !== '--approve' || !/^[a-f0-9]{64}$/.test(tail[3] ?? '')) throw new Error('invalid tier authorization or unexpected options')
  return { execute: mode === '--execute', tier, approve: tail[3] } as const
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = validateLaunch(process.argv.slice(2))
  const { quote, approval, options } = await prepareRouteA(args.tier)
  console.log(json({ tier: args.tier, maxScheduledGames: quote.maxScheduledGames, estimatedTotalCny: quote.estimatedTotalCny, hardCny: quote.hardCny, approval, preflightGames: 0, preflightRequests: 0 }))
  if (args.execute) {
    if (args.approve !== approval) throw new Error('registration digest mismatch')
    if (quote.assetRegistration) await mkdir(join(pkg, quote.assetRegistration.outRoot))
    for (const optionsForArm of options) await evolveV3({ ...optionsForArm, execute: true })
  }
}
