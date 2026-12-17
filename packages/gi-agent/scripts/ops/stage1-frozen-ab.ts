// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

import '@gi-tcg/core/builder'
import getData from '@gi-tcg/data'
import { DEFAULT_ASSETS_MANAGER } from '@gi-tcg/assets-manager'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile } from 'node:fs/promises'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { consumeCompactReflectPatch } from '../../src/runtime/plan-oneshot/cli/compact-reflect-patch.js'
import { chatCompletion } from '../../src/runtime/plan-oneshot/cli/llm.js'
import { BudgetLedger } from '../../src/runtime/plan-oneshot/evolution/v3-budget.js'
import { applyReflectLineage } from '../../src/runtime/plan-oneshot/plan-lineage.js'
import { loadPortfolioWithValidation, type ResolvedPortfolio } from '../../src/runtime/plan-oneshot/portfolio.js'
import type { PlanTraceFile } from '../../src/runtime/plan-oneshot/trace.js'
import type { GamePlanV1 } from '../../src/runtime/plan-oneshot/game-plan-v1.js'
import type { PatchPlanTarget } from '../../src/runtime/plan-oneshot/plan-patch.js'
import { planFeaturesPresentIn } from '../../src/runtime/plan-oneshot/evolution/v4-behavior-id.js'
import { FROZEN_COMBO } from './v4-turn-solver-pairing.js'
import { runStage1Pair } from '../stage1-frozen-pair.js'
import { ARMS, checkInputs, json, launchMode, load, MOCK, OPPONENTS, PAID, pairedResults, PKG, POLICY, RATING, REG, save, sha, type Arm, type ScoreRow } from './stage1-frozen-design.js'
import { identity, prepare, publishPreflight, type Prepared } from './stage1-frozen-registration.js'
import { guardLoopback, localModel } from './stage1-frozen-mock.js'
import { attribution, mockSameStateProbe } from './stage1-frozen-attribution.js'

async function publishChild(dir: string, base: ResolvedPortfolio, target: PatchPlanTarget, touched: string[]) {
  await mkdir(join(dir, 'plans'))
  const layer = async (route: string, ref: string, next: GamePlanV1, parent: GamePlanV1) => {
    if (touched.includes(route)) applyReflectLineage(next, { publishedPlan: parent })
    else assert.deepEqual(next, parent, 'unmodified layer changed')
    await save(join(dir, ref), next)
  }
  await layer('general', 'plans/general.json', target.general, base.general)
  const singles = []
  for (const s of base.singles) {
    const next = target.singles.find(l => l.label === s.label)!.plan
    const planRef = `plans/single.${s.label}.json`
    await layer(`single:${s.label}`, planRef, next, s.plan)
    singles.push({ label: s.label, opponentDeckCode: s.opponentDeckCode, planRef })
  }
  const path = join(dir, 'portfolio.json')
  await save(path, { version: 'PlanPortfolioV1', generalPlan: 'plans/general.json', singles,
    lineage: { generalId: target.general.planId, singles: Object.fromEntries(target.singles.map(s => [s.label, s.plan.planId])) } })
  const { portfolio } = await loadPortfolioWithValidation(path)
  assert.equal(portfolio.generalId, target.general.planId)
  assert.deepEqual(portfolio.singles.map(s => s.planId), target.singles.map(s => s.plan.planId))
  return { portfolio, path }
}

async function propose(p: Prepared, arm: Arm, dir: string, binding: { baseUrl: string; apiKey: string; ledger: BudgetLedger }) {
  await mkdir(dir)
  const { general, singles } = p.portfolio
  const base: PatchPlanTarget = { general, singles: singles.map(({ label, plan }) => ({ label, plan })) }
  const context = (plan: GamePlanV1) => ({ deck: DEFAULT_ASSETS_MANAGER.decode(general.context.deckCode), data: getData('v4.0.0'),
    ...(plan.context.opponent.kind === 'known_deck' ? { opponentDeck: DEFAULT_ASSETS_MANAGER.decode(FROZEN_COMBO.singles[0].opponentDeckCode) } : {}) })
  let suffix = '', status: 'rejected-retained' | 'patched' = 'rejected-retained'
  let target = base, touched: string[] = []
  const requests: string[] = []
  for (let attempt = 1; attempt <= POLICY.maxCallsPerArm; attempt++) {
    const system = p.systems[arm], user = p.user + suffix
    assert.ok(Buffer.byteLength(suffix) <= POLICY.maxRepairFeedbackBytes)
    let reservationId: string | null = null
    await save(join(dir, `request-${attempt}.json`), { arm, attempt, model:POLICY.model, system, user, evidenceSha256:p.receipt.evidence.sha256 })
    const reply = await chatCompletion({ binding, system, user, model: POLICY.model, temperature: POLICY.temperature, seed: POLICY.modelSeed,
      maxTokens: POLICY.maxOutputTokens, timeoutMs: POLICY.timeoutMs, stream: true, visibleContentOnly: true, thinking: POLICY.thinking, reasoningEffort: POLICY.reasoningEffort, singleRequest: true,
      onRequest: id => { assert.ok(id); reservationId = id; requests.push(id) } }).catch(async () => {
        // Never serialize a provider's raw error or partial response. Billing/usage belongs to the ledger.
        const row = (await binding.ledger.readCallTranscripts()).find(r => r.reservationId === reservationId)
        await save(join(dir, `failure-${attempt}.json`), { reservationId, arm, attempt, outcome:row?.outcome ?? (reservationId ? 'unverified' : 'not-dispatched'), failureStage:row?.failureStage ?? null })
        throw new Error(`proposal stopped: ${arm}, attempt ${attempt}, reservation ${reservationId ?? 'none'}, failure stage ${row?.failureStage ?? 'unknown'}`)
      })
    assert.ok(reservationId)
    let raw: unknown
    try { raw = JSON.parse(reply.content) } catch { raw = null }
    const result = reply.refusal || reply.finishReason !== 'stop' ? { ok: false as const, issues: ['expected complete visible JSON patch'] }
      : consumeCompactReflectPatch(base, raw, context, arm === 'stage1-patch', POLICY.maxOps)
    await save(join(dir, `reply-${attempt}.json`), { reservationId, userSha256: sha(user), systemSha256: sha(system), content: reply.content, finishReason: reply.finishReason,
      accepted: result.ok, ...(result.ok ? { touchedLayers: result.touchedLayers } : { issues: result.issues }) })
    if (result.ok) { target = result.portfolio; touched = result.touchedLayers; status = 'patched'; break }
    // Do not append the previous response or opponent details. The quote bounds this feedback independently of reply size.
    suffix = '\nPrevious patch rejected. Return a corrected patch. ' + result.issues.join(' ').replace(/[^\x20-\x7e]/g, ' ').slice(0, 900)
  }
  const child = await publishChild(dir, p.portfolio, structuredClone(target), touched)
  const behaviorId = identity(child.portfolio, arm)
  const features = planFeaturesPresentIn([{ route: 'general', plan: child.portfolio.general }, ...child.portfolio.singles.map(s => ({ route: `single:${s.label}`, plan: s.plan }))])
  const revision = { arm, status, touched, requests, features, portfolioId: child.portfolio.portfolioId, behaviorId, parent: FROZEN_COMBO.portfolioId,
    idVersion: arm === 'v3-patch' ? 3 : 4, commonUserSha256: sha(p.user), evidenceSha256: p.receipt.evidence.sha256 }
  await save(join(dir, 'revision.json'), revision)
  return { ...child, revision }
}

async function run(p: Prepared, mode: 'mock' | 'execute') {
  const isMock = mode === 'mock'
  const root = isMock ? await mkdtemp(join(PKG, 'output/stage1-frozen-mock-')) : join(PKG, PAID)
  if (!isMock) await mkdir(root) // Exclusive, including subsequent attempts after a partial paid run.
  await save(join(root, 'registration.json'), { approval: p.approval, mode, ...p.receipt })
  const seeds = isMock ? MOCK : RATING
  const maxGames = seeds.length * OPPONENTS.length * ARMS.length * 2
  const ledger = await BudgetLedger.init({ dir: join(root, 'budget'), maxGames, maxCalls: POLICY.maxCallsPerArm * ARMS.length,
    maxTokens: p.receipt.prompt.arms.reduce((v,a) => v+2*(a.inputUpper+a.outputCap)+POLICY.maxRepairFeedbackBytes,0),
    allowedModels: [POLICY.model], ...(isMock ? {} : { maxCny: POLICY.maxCny, pricing: { [POLICY.model]: POLICY.pricing }, allowedEndpointHosts: [new URL(POLICY.endpoint).hostname] }) })
  const mock = isMock ? await localModel(p.systems, p.user) : null
  const restoreNetwork = mock && guardLoopback(mock.baseUrl)
  let interrupted: { reserved: number; transcripts: number; open: number; chargedCny: number; failureStage?: string } | undefined
  try {
    const binding = mock ? { baseUrl: mock.baseUrl, apiKey: mock.apiKey, ledger } : { baseUrl: POLICY.endpoint, apiKey: process.env.OPENAI_API_KEY ?? '', ledger }
    if (isMock) assert.match(binding.baseUrl, /^http:\/\/127\.0\.0\.1:[0-9]+$/)
    assert.ok(binding.apiKey, 'missing explicit credential')
    if (mock) {
      const probe = await BudgetLedger.init({ dir: join(root, 'fault-budget'), maxCalls: 1, allowedModels: [POLICY.model] })
      let id: string | null = null
      await assert.rejects(chatCompletion({ binding: { ...binding, ledger: probe }, system: 'Offline interrupted-stream fixture', user: 'abort', model: POLICY.model, maxTokens: 32,
        visibleContentOnly: true, timeoutMs: 5000, singleRequest: true, stream: true, onRequest: x => { id = x } }))
      const [row] = await probe.readCallTranscripts(), fault = await probe.snapshot()
      assert.ok(row && id && row.reservationId === id && row.outcome === 'failed' && row.failureStage === 'stream-read' && !row.usage)
      assert.equal(fault.totals.callsReserved, 1); assert.equal(fault.openCalls, 0); assert.equal(fault.committed.cny, 0)
      interrupted = { reserved: 1, transcripts: 1, open: fault.openCalls, chargedCny: fault.committed.cny, failureStage: row.failureStage }
    }
    const children = new Map<Arm, Awaited<ReturnType<typeof propose>>>()
    // Seal both children before producing any rating observations.
    for (const arm of ARMS) children.set(arm, await propose(p, arm, join(root, arm), binding))
    const revisions = [...children.values()].map(c => c.revision)
    if (isMock) {
      assert.deepEqual(mock!.requests.map(r => r.arm), ARMS)
      assert.ok(revisions.every(c => c.status === 'patched' && c.portfolioId !== FROZEN_COMBO.portfolioId))
    }
    assert.notEqual(revisions[0].behaviorId, revisions[1].behaviorId)
    let controlled: ReturnType<typeof mockSameStateProbe> | undefined
    const rows: (ScoreRow & { trace: string } & ReturnType<typeof attribution>)[] = []
    for (const [i, seed] of seeds.entries()) for (const [j, opponent] of OPPONENTS.entries()) for (const arm of ((i+j)%2 ? [...ARMS].reverse() : ARMS)) {
      const child = children.get(arm)!
      const parentDir = join(root, arm, 'rating', opponent)
      await mkdir(parentDir, { recursive: true })
      const reservation = await ledger.reserveGames({ count: 2, reason: `${arm}/${opponent}/${seed}` })
      assert.ok(reservation.ok)
      const pair = await runStage1Pair({ portfolioPath: child.path, opponent, seed, outDir: join(parentDir, String(seed)) })
      assert.deepEqual(pair.seats.map(s => s.seat).sort(), [0, 1])
      await ledger.settleGames(reservation.reservationId, pair.seats.length)
      for (const s of pair.seats) {
        const t: PlanTraceFile = await load(s.tracePath)
        assert.equal(t.side, s.seat)
        assert.equal(t.portfolioId, child.portfolio.portfolioId)
        assert.equal(t.routing, opponent === 'train' ? 'single:train' : 'general-only')
        assert.ok(t.entries.length && !t.entries.some(e => e.tacticalSolver))
        if (isMock && !controlled && arm === 'stage1-patch' && t.summary.rounds >= 4 && t.entries.some(e => e.method === 'action' && e.round >= 4)) controlled = mockSameStateProbe(t, child.portfolio, p.portfolio)
        rows.push({ arm, opponent, seed, seat: s.seat, score: s.score, trace: relative(root, s.tracePath), ...attribution(t, child.portfolio) })
      }
    }
    const snapshot = await ledger.snapshot(), transcripts = await ledger.readCallTranscripts()
    assert.equal(snapshot.openCalls + snapshot.openGames, 0)
    assert.equal(snapshot.totals.gamesSettled, maxGames)
    const ids = transcripts.map(t => t.reservationId).sort()
    assert.equal(ids.length, snapshot.totals.callsReserved)
    assert.equal(new Set(ids).size, ids.length)
    assert.deepEqual(revisions.flatMap(r => r.requests).sort(), ids)
    const activation = Object.fromEntries(ARMS.map(a => [a, Object.fromEntries((['defeatSelections','defeatCompared','defeatChanged','bucketMatches','bucketCompared','bucketChanged','scopedRerollMatches','handTargetVisible','tacticalMatches'] as const).map(k => [k, rows.filter(r => r.arm === a).reduce((v,r) => v+r[k], 0)]))]))
    if (isMock) assert.ok(controlled && activation['stage1-patch'].tacticalMatches > 0 && controlled.rerollMultisetsCompared > 0)
    assert.equal(activation['v3-patch'].defeatSelections + activation['v3-patch'].bucketMatches, 0)
    if (isMock) { assert.ok(activation['stage1-patch'].defeatSelections > 0 && activation['stage1-patch'].bucketMatches > 0); assert.equal(snapshot.committed.cny, 0) }
    await checkInputs()
    const report = { schema: 'stage1-frozen-pair-report/1', mode, approval: p.approval, scoreInterpretation: isMock ? 'hand-written fixtures; no evidence of model or treatment strength' : 'development only',
      revisions, activation, controlled, ...(interrupted ? { separateTransportFault: interrupted } : {}), scores: pairedResults(rows, seeds), games: rows.length, solverTriggers: 0, openCalls: snapshot.openCalls, openGames: snapshot.openGames,
      transcriptCount: ids.length, callsReserved: snapshot.totals.callsReserved, committedCny: snapshot.committed.cny, rows }
    await save(join(root, 'report.json'), report)
    console.log(json({ report: relative(PKG, join(root, 'report.json')), games: report.games, activation, transcripts: ids.length, committedCny: report.committedCny }))
  } finally { restoreNetwork?.(); await mock?.close() }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = launchMode(process.argv.slice(2)), p = await prepare()
  if (args.mode === 'dry-run') {
    console.log(json({ path: await publishPreflight(p), approval: p.approval, quote: p.receipt.quote, schedule: p.receipt.schedule, ...p.receipt.preflight }))
  } else {
    if (args.mode === 'execute') {
      assert.equal(args.approval, p.approval, 'approval does not match current registration')
      assert.equal(await readFile(join(PKG, REG, `preflight-${p.approval}.json`), 'utf8'), json(p.receipt), 'run --dry-run and review the exact receipt first')
    }
    await run(p, args.mode)
  }
}
