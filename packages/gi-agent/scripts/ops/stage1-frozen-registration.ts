// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { DEFAULT_ASSETS_MANAGER } from '@gi-tcg/assets-manager'
import { loadPortfolioWithValidation, type ResolvedPortfolio } from '../../src/runtime/plan-oneshot/portfolio.js'
import { estimateInputTokensUpperBound } from '../../src/runtime/plan-oneshot/evolution/v3-budget.js'
import { behaviorIdOf, v3BaselineBehaviorIdOf, type V4RunConfigV1 } from '../../src/runtime/plan-oneshot/evolution/v4-behavior-id.js'
import { TURN_SOLVER_DISABLED } from '../../src/runtime/plan-oneshot/evolution/turn-solver-config.js'
import { compactReflectPatchSystem, STAGE1_PATCH_FEATURES } from '../../src/runtime/plan-oneshot/cli/compact-reflect-patch.js'
import { FROZEN_COMBO, REFERENCE_OPPONENTS } from './v4-turn-solver-pairing.js'
import { ARMS, checkInputs, EVIDENCE, FROZEN, INVENTORY, json, OPPONENTS, PAID, PKG, POLICY, RATING, REG, sha, type Arm } from './stage1-frozen-design.js'

export const stage1Config: V4RunConfigV1 = { schema: 'v4-runtime-config/1', planFeatures: [...STAGE1_PATCH_FEATURES], turnSolver: TURN_SOLVER_DISABLED }
export function identity(p: ResolvedPortfolio, arm: Arm) {
  const layers = [{ route: 'general', plan: p.general }, ...p.singles.map(s => ({ route: `single:${s.label}`, plan: s.plan }))]
  return arm === 'v3-patch' ? v3BaselineBehaviorIdOf(layers) : behaviorIdOf(layers, stage1Config)
}

function sketch(plan: ResolvedPortfolio['general']) {
  const p = plan as typeof plan & { intents?: { id: string; entry_when?: unknown; rules: unknown[] }[] }
  const strip = (_: string, v: unknown) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'reason')) : v
  return JSON.parse(JSON.stringify({ planId: p.planId, opening: p.opening, phases: p.phases, rules: p.rules,
    fallback: p.fallback, intents: p.intents?.map(i => ({ id: i.id, entry_when: i.entry_when, rules: i.rules })) }, strip))
}

async function sourceDigest() {
  const names: string[] = [
    '../../pnpm-lock.yaml', 'package.json', '../config/bin/gnx.mjs', 'scripts/stage1-frozen-pair.ts', 'scripts/stage1-frozen-inventory.ts',
    'scripts/stage1-frozen-supplement.ts', '../../docs/records/implemented/testing/2026-12-10-route-a-light-retest.md',
    ...['v4-route-a-light-controls.ts', 'stage1-frozen-attribution.ts', 'v4-turn-solver-pairing.ts', 'stage1-frozen-design.ts', 'stage1-frozen-registration.ts', 'stage1-frozen-ab.ts', 'stage1-frozen-mock.ts'].map(n => `scripts/ops/${n}`),
  ]
  // Bind current runtime sources (including uncommitted changes) and the cross-package JS actually loaded by gnx.
  async function walk(dir: string, accept: RegExp) {
    for (const e of await readdir(resolve(PKG, dir), { withFileTypes: true })) {
      const path = `${dir}/${e.name}`
      if (e.isDirectory()) await walk(path, accept)
      else if (e.isFile() && accept.test(e.name) && !e.name.endsWith('.test.ts')) names.push(path)
    }
  }
  await walk('src', /\.(?:ts|md|json)$/)
  for (const pkg of ['core', 'data', 'utils', 'typings', 'assets-manager']) {
    names.push(`../${pkg}/package.json`)
    const entry = import.meta.resolve(`@gi-tcg/${pkg}`)
    assert.ok(!entry.includes('/src/'), 'use default gnx distribution dependencies, not development condition')
    await walk(`../${pkg}/dist`, /\.(?:m?js|cjs|json)$/)
  }
  const files: string[][] = []
  const sorted = names.sort()
  for (let i = 0; i < sorted.length; i += 32) files.push(...await Promise.all(sorted.slice(i, i + 32).map(async n => [n, sha(await readFile(resolve(PKG, n)))])))
  return { sha256: sha(json(files)), files: files.length, node: process.version }
}

export async function prepare() {
  const seeds = await checkInputs()
  const portfolio = (await loadPortfolioWithValidation(FROZEN)).portfolio
  assert.equal(portfolio.portfolioId, FROZEN_COMBO.portfolioId)
  const v3 = identity(portfolio, ARMS[0]), v4 = identity(portfolio, ARMS[1])
  assert.equal(v3, FROZEN_COMBO.ratedHash)
  assert.notEqual(v4, v3)
  const evidencePath = `${INVENTORY}/evidence.json`
  const evidence = await readFile(join(PKG, evidencePath), 'utf8')
  assert.ok(Buffer.byteLength(evidence) > 50 && Buffer.byteLength(evidence) < 64000)
  const extraPath = `${INVENTORY}/supplement.json`
  const extraBytes = await readFile(join(PKG, extraPath), 'utf8'), extra = JSON.parse(extraBytes)
  const base = JSON.parse(evidence)
  assert.equal(extra.parentPortfolioId, FROZEN_COMBO.portfolioId); assert.equal(base.games, 64); assert.equal(extra.games, base.games)
  const deck = DEFAULT_ASSETS_MANAGER.decode(portfolio.general.context.deckCode)
  const compactEvidence = { perspective: base.perspective, games: base.games, actions: base.actions, counts: Object.fromEntries(Object.entries(base.categories).map(([k, x]) => {
    const c = x as { condition: string; denominator: number; observed: number; unknown: number; limit: string; examples: { observed?: unknown } }
    return [k, { criterion:c.condition, denominator:c.denominator, observed:c.observed, unknown:c.unknown, limit:c.limit, example:c.examples.observed }]
  })), replacement: extra.replacement, reroll: { basis:extra.reroll.base, totals:extra.reroll.totals, bySkillIntent:extra.reroll.byActualSkillIntent,
    byRound:Object.fromEntries(Object.entries(extra.reroll.byRound as Record<string,{withGap:number;known:number}>).map(([k,x])=>[k,[x.withGap,x.known]])) },
    cards: { basis:extra.cards.base, definitions:extra.cards.definitions, totals:extra.cards.totals, delayed:extra.cards.delayed,
      byKeyCard:Object.fromEntries(Object.entries(extra.cards.byDefId as Record<string,{seenInstances:number;retainedCrossRound:number;coreDiscard:number;terminalCopies:number}>).filter(([,x])=>x.seenInstances>0).map(([k,x])=>[k,{seen:x.seenInstances,crossRound:x.retainedCrossRound,discard:x.coreDiscard,terminal:x.terminalCopies}])) },
    roundPairFormat:'byRound values = [withGap, known]',
    examples:Object.fromEntries(Object.entries(extra.examples as Record<string,unknown[]>).map(([k,v])=>[k,v[0]])) }
  const user = 'Frozen portfolio. Rules addressed as <layer>:global:<priority>, <layer>:phase:<phaseId>:<priority> or <layer>:intent:<id>:global:<priority>. Do not rewrite the graph. Prefer a small change with a cited observed decision. Opportunity counts are not causal claims.\n'
    + JSON.stringify({ ownDeck:{characters:deck.characters, cards:[...new Set(deck.cards)]}, general: sketch(portfolio.general), singles: portfolio.singles.map(s => ({ layer: `single:${s.label}`, tree: sketch(s.plan) })) })
    + '\nShared player-view evidence (only development games):\n' + JSON.stringify(compactEvidence)
  assert.ok(Buffer.byteLength(user) <= 40_000, 'shared user message exceeds 40 KB')
  const systems = Object.fromEntries(ARMS.map(a => [a, compactReflectPatchSystem(a === 'stage1-patch', POLICY.maxOps)])) as Record<Arm,string>
  assert.ok(systems['stage1-patch'].startsWith(systems['v3-patch']))
  const arms = ARMS.map(a => {
    const system = systems[a], inputUpper = estimateInputTokensUpperBound([system, user])
    const chargeMicro = (tokens: number) => tokens * POLICY.pricing.inputCnyPerMillionTokens + POLICY.maxOutputTokens * POLICY.pricing.outputCnyPerMillionTokens
    return { arm: a, systemSha256: sha(system), systemBytes: Buffer.byteLength(system), inputUpper, outputCap: POLICY.maxOutputTokens,
      firstCallMicroCnyUpper: chargeMicro(inputUpper), correctionMicroCnyUpper: chargeMicro(inputUpper + POLICY.maxRepairFeedbackBytes) }
  })
  const allAttemptsMicroCny = arms.reduce((v, a) => v + a.firstCallMicroCnyUpper + a.correctionMicroCnyUpper, 0)
  assert.ok(allAttemptsMicroCny <= POLICY.maxCny * 1e6)
  const receipt = { schema: 'frozen-stage1-increment/1', seeds, policy: POLICY, source: await sourceDigest(),
    frozen: FROZEN_COMBO, opponents: [...REFERENCE_OPPONENTS, { id: 'mirror', frozen: FROZEN_COMBO.portfolioId }],
    solver: 'disabled', identityProbe: { v3, v4 }, stage1Config, evidence: { path: evidencePath, sha256: sha(JSON.stringify(compactEvidence)), inventoryFileSha256: sha(evidence), bytes: Buffer.byteLength(evidence), extraPath, extraSha256: sha(extraBytes) },
    prompt: { commonUserSha256: sha(user), commonUserBytes: Buffer.byteLength(user), arms },
    schedule: { newAuthorCalls: 0, patchRounds: 1, initialCalls: 2, maxDispatches: 4, modelStage: '1 patch proposal per arm, same parent; compare access to Stage 1 plus its instructions, not any individual Stage 1 subfeature',
      decisionRule: 'report all results without promotion. Positive development evidence requires nonzero natural activation and lower endpoint of paired95 > 0. Upper endpoint < 0 indicates harm for this pair; otherwise inconclusive. Never select a new proposal or open holdout based on V.',
      baselineGamesAlreadyPlayed: EVIDENCE.length * OPPONENTS.length * 2,
      ratingGames: RATING.length * ARMS.length * OPPONENTS.length * 2, paidOutput: PAID, repair: 'one content-only correction per arm; no transport retries', rejection: 'after two invalid replies retain parent; infrastructure or transport failure stops pair',
      primary: 'four equal-weight opponents; stage1 minus v3, then average seats, then raw seeds. Win 1, draw 0.5, loss 0.', secondary: 'per-opponent paired differences; each arm versus frozen mirror minus 0.5', inference: 'paired percentile bootstrap, 10000 draws of common raw seeds; no intermediate rating or selection' },
    quote: { method: 'uncached UTF-8 byte token upper bound plus framing; full output cap; no mock usage as price data',
      firstAttemptsMicroCny: arms.reduce((v, a) => v + a.firstCallMicroCnyUpper, 0), allAttemptsMicroCny,
      illustration: { assumptions: '3 UTF-8 bytes/input token plus framing, 8192 output tokens (including reasoning) per request, 0 cache hits; not measured usage', firstTwoCny: arms.reduce((v,a) => v+(Math.ceil((a.inputUpper-96)/3)+96)*2/1e6+8192*8/1e6,0) },
      historicalComparatorCny: 7.004320 / 62 * 2, historicalSource: 'Route A 02: settled CNY per known response times two. Different tasks, longer messages, not an estimate for these patches.', hardCny: POLICY.maxCny },
    preflight: { games: 0, requests: 0, cny: 0 } }
  const approval = sha(json(receipt))
  return { portfolio, systems, user, approval, receipt }
}
export type Prepared = Awaited<ReturnType<typeof prepare>>
export async function publishPreflight(p: Prepared) {
  const directory = join(PKG, REG)
  await mkdir(directory, { recursive: true })
  const file = join(directory, `preflight-${p.approval}.json`)
  const text = json(p.receipt)
  try { await writeFile(file, text, { flag: 'wx' }) } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    assert.equal(await readFile(file, 'utf8'), text, 'existing receipt differs')
  }
  return relative(PKG, file)
}
