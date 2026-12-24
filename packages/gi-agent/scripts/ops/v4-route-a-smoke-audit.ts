// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

/** Read only a freshly generated smoke tree. Success is based on disk artifacts, not canned replies. */
import assert from "node:assert/strict"
import { readFile, readdir } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path"
import { behaviorIdOf, behaviorIdVersionOfLayers, v4FieldPathsPresentIn, ROUTE_A_PLAN_FEATURES } from "../../src/runtime/plan-oneshot/evolution/v4-behavior-id.js"
import { probeStage1 } from "./v4-route-a-smoke-probes.js"
import { loadPortfolioWithValidation } from "../../src/runtime/plan-oneshot/portfolio.js"
import { generalStageCoverageIssues } from "../../src/runtime/plan-oneshot/v4-stage-gate.js"
import type { V3ConfigV1 } from "../../src/runtime/plan-oneshot/evolution/v3-config.js"
import type { BudgetLedgerState } from "../../src/runtime/plan-oneshot/evolution/v3-budget.js"
import type { V3HistoryLineage } from "../../src/runtime/plan-oneshot/evolution/v3-population-history.js"
import type { GamePlanV2 } from "../../src/runtime/plan-oneshot/game-plan-v2.js"
import type { PlanTraceFile } from "../../src/runtime/plan-oneshot/trace.js"
import { V3_SMOKE_DEFAULT_MODEL } from "./v3-smoke-inputs.js"
import { BUCKET_REASON } from "./v4-route-a-smoke-replies.js"
import { shadowCacheLedger, type CacheSample } from "./v4-route-a-smoke-pricing.js"
import { costReadoutOf } from "./v3-multigen-report.js"

const read = async (f: string) => JSON.parse(await readFile(f, "utf8"))
async function* files(dir: string): AsyncGenerator<string> {
  for (const ent of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, ent.name)
    if (ent.isDirectory()) yield* files(path)
    else if (ent.isFile()) yield path
  }
}
const stages = { "author-0": 3, "author-1": 3, "author-2": 3, mutation: 3, crossover: 1, me1: 1, me2: 1, single: 3 }
export function checkLedger(ledger: BudgetLedgerState, count: number) {
  const t = ledger.totals
  assert.equal(ledger.open.length, 0, "unclosed reservations")
  assert.equal(t.callsReserved, count); assert.equal(t.callsSettled, count)
  assert.equal(t.callsFailed + t.callsRetried + t.callsDiscarded + t.callsModelMismatch + t.callsModelUnverifiable + t.usageMissing + t.tokensUpperBound, 0)
  assert.ok(t.tokensSettled > 0 && t.tokensSettled <= ledger.config.maxTokens!)
  assert.ok(t.gamesSettled > 0 && t.gamesSettled <= ledger.config.maxGames!)
  assert.equal(t.gamesReserved, t.gamesSettled + t.gamesReleased)
}
async function audit(root: string, evidenceDir: string, v4: boolean) {
  const arm = v4 ? "v4-me-mental" : "v3-me-mental"
  const dir = join(root, arm)
  const local = (base: string, path: string) => {
    const absolute = resolve(base,path), rel = relative(dir,absolute)
    assert.ok(rel && !rel.startsWith("..") && !isAbsolute(rel), "unexpected artifact outside this arm")
    return absolute
  }
  const config: V3ConfigV1 = await read(join(dir, "inputs/manifest.json"))
  assert.equal(config.arm, arm); assert.equal(config.runConfig?.turnSolver.enabled ?? false, false)
  assert.equal(config.runConfig?.executionPolicy, undefined)
  if (v4) assert.deepEqual([...(config.runConfig?.planFeatures ?? [])].sort(), [...ROUTE_A_PLAN_FEATURES].sort())
  else assert.equal(config.runConfig, undefined)
  const freeze = await read(join(dir, "inputs/comparison.json"))
  assert.equal(freeze.schema, "v4-route-a-freeze/1")
  const receipt = await read(join(dir, "inputs/preflight.json"))
  assert.equal(receipt.comparisonSha256, freeze.sha256)
  const pool = await read(join(dir, "inputs/seed-pools.json"))
  assert.deepEqual(pool.pools.map((p: {role: string; round: number}) => `${p.role}:${p.round}`).sort(), ["evidence:0", "evidence:1", "evidence:2", "rating:0", "rating:1", "rating:2"])
  const http = await read(join(root, `${arm}.requests.json`))
  assert.match(http.endpoint, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.equal(http.rejectedPath + http.rejectedMethod + http.malformed, 0)
  const counts: Record<string, number> = {}
  for (const r of http.requests) {
    assert.equal(r.model, V3_SMOKE_DEFAULT_MODEL); assert.equal(r.method, "POST"); assert.equal(r.path, "/chat/completions")
    counts[r.sessionKey] = (counts[r.sessionKey] ?? 0) + 1
  }
  assert.deepEqual(counts, stages)
  assert.equal(http.prompts.length, http.requests.length)
  for (const p of http.prompts) {
    // ME1 is a diagnosis-only prompt with no trees; its system is identical on both arms.
    assert.equal(p.v4Vocabulary, v4 && p.stage !== "me1", `${arm}: incorrect prompt for ${p.stage}`)
  }
  const ledger: BudgetLedgerState = await read(join(dir, "budget/ledger.json"))
  checkLedger(ledger, http.requests.length)
  const cost = await costReadoutOf(dir, ledger)
  assert.ok(cost.requestCoverageComplete && cost.usageComplete && cost.cacheBreakdownComplete)
  assert.equal(cost.promptCacheHitTokens + cost.promptCacheMissTokens, cost.promptTokens)
  assert.equal(cost.promptTokens + cost.completionTokens, ledger.totals.tokensSettled)
  const training = await read(join(dir, "training-summary.json"))
  const lineage: V3HistoryLineage[] = training.history.events.filter((e: {kind: string}) => e.kind === "lineage")
  assert.deepEqual(lineage.map(e => e.origin), ["author", "author", "author", "mutate", "crossover", "metaInject", "metaInject"])
  const crossed = lineage.find(e => e.origin === "crossover")!
  assert.equal(crossed.contributions?.length, 2)
  assert.equal(new Set(crossed.parentBehaviorIds).size, 2)
  assert.ok(crossed.contributions.every(c => crossed.parentBehaviorIds.includes(c.parentBehaviorId) && c.modules.length > 0))
  assert.deepEqual(training.generations.map((r: {generation: number}) => r.generation), [0, 1, 2])
  assert.ok(["adopt", "keep-parent"].includes(training.lastGate?.decision), JSON.stringify(training.lastGate))
  assert.equal(training.lastGate.intermediate.usedForDecision, false)
  assert.equal(training.lastGate.publicRefs.present, 2)
  const ids = new Set(lineage.map(e => e.candidateId))
  const verified = new Map<string, string>()
  const plans: { file: string; id: string; origin: string; version: number; fields: string[] }[] = []
  const observed = { games: 0, actions: 0, solver: 0, bucketRerolls: 0, defeatReplacements: 0, open: 0, convert: 0, close: 0, convertEdges: 0, closeEdges: 0, tacticalRuleHits: 0 }
  const examples: Record<string, string> = {}
  const confirmReuse = new Map<string, { quick: Set<string>; confirm: Set<string> }>()
  const samples: CacheSample[] = []
  const transcriptCounts: Record<string, number> = {}
  const expectedCommands: Record<string,string[]> = { mutation:["patch","patch","final"], crossover:["crossover"], me1:["metaInsight"], me2:["insightMapping"] }
  for await (const file of files(dir)) {
    const name = basename(file)
    if (name.endsWith(".transcript.jsonl")) {
      const lines = (await readFile(file, "utf8")).trim().split(/\r?\n/)
      const records = lines.map(line=>JSON.parse(line))
      const path = relative(dir,file).replaceAll("\\", "/")
      const author = path.match(/^g0\/proposal\/candidate-(\d+)\//)
      const stage = author ? `author-${author[1]}` : path.includes("/mutate/") ? "mutation" : path.includes("/crossover/") ? "crossover" : path.includes("/me/insight/") ? "me1" : path.includes("/me/inject/") ? "me2" : path.includes("/singles/") ? "single" : "unknown"
      assert.deepEqual(records.map(r=>r.command), expectedCommands[stage] ?? ["route_compare","draft","final"], path)
      transcriptCounts[stage] = (transcriptCounts[stage] ?? 0) + records.length
      for (const [i, r] of records.entries()) samples.push({ source: `${relative(root,file)}:${i+1}`, usage: r.usage })
    }
    // Batch evidence also contains a copy of the input manifest, not a relocatable portfolio.
    // Only load authored artifacts from the proposal/ME/published directories.
    if (/^g\d+\/(proposal|me\/inject|singles)\//.test(relative(dir,file).replaceAll("\\", "/")) && /^portfolio\..+\.json$/.test(name)) {
      const mf = await read(file)
      if (mf.version !== "PlanPortfolioV1") continue
      const general: GamePlanV2 = await read(local(dirname(file), mf.generalPlan))
      const layers = [{ route: "general", plan: general }]
      const id = behaviorIdOf(layers, config.runConfig)
      if (!ids.has(id)) continue // published and input copies are independently checked below
      const origin = lineage.find(e => e.candidateId === id)!.origin
      const fields = v4FieldPathsPresentIn(layers)
      if (v4) {
        assert.deepEqual(generalStageCoverageIssues(general), [])
        for (const feature of ["top:handPolicy", "top:onDefeatChooseActive", "opening.reroll[].buckets", "intents[].phaseClass", "intents[].allowEarlyEndForInitiative", "when:self.active.canAct"]) assert.ok(fields.includes(feature), `${file}: missing ${feature}`)
        if (origin === "mutate") assert.equal(general.handPolicy!.protect![0]!.lastRound, 2, "mutation must change the actual published policy")
      } else assert.deepEqual(fields, [])
      const version = behaviorIdVersionOfLayers(layers, config.runConfig)
      assert.equal(version, v4 ? 4 : 3)
      verified.set(id, file); plans.push({ id, file: relative(root, file), origin, version, fields })
    }
    if (name !== "plan_trace.json") continue
    const trace: PlanTraceFile = await read(file)
    const stage = relative(dir,file).replaceAll("\\", "/").match(/^(g\d+\/candidates\/[0-9a-f]+)\/(quick|confirm)\//)
    if (stage) {
      const set = confirmReuse.get(stage[1]!) ?? {quick:new Set<string>(), confirm:new Set<string>()}
      confirmReuse.set(stage[1]!,set)
      const key = `${trace.seed}:${trace.side}:${trace.deckCodes![1-trace.side]}`
      assert.ok(!set.quick.has(key) && !set.confirm.has(key), `replayed Q/C game ${file}`)
      set[stage[2] as "quick"|"confirm"].add(key)
    }
    observed.games++
    for (const e of trace.entries) {
      const hit = (key: keyof typeof observed) => { observed[key]++; examples[key] ??= `${relative(root, file)}#seq=${e.seq}` }
      if (e.method === "action") observed.actions++
      if (e.tacticalSolver) hit("solver")
      if (e.matchedRule?.reason === BUCKET_REASON && e.method === "rerollDice" && !e.fallbackUsed) hit("bucketRerolls")
      if (e.defeatReplacement?.source === "onDefeatChooseActive") hit("defeatReplacements")
      if (e.intent?.id === "setup" && e.round === 1) hit("open")
      if (e.intent?.id === "pivot" && e.round >= 2) hit("convert")
      if (e.intent?.id === "close" && e.round >= 3) hit("close")
      if (e.intent?.id === "pivot" && e.intent.from === "setup") hit("convertEdges")
      if (e.intent?.id === "close" && e.intent.from === "pivot") hit("closeEdges")
      if (e.matchedRule?.intentId === "close" && e.matchedRule.priority === 10) hit("tacticalRuleHits")
    }
  }
  assert.deepEqual([...verified.keys()].sort(), [...ids].sort())
  assert.equal(ids.size, 7)
  const qc = [...confirmReuse].map(([key, v]) => ({ key, quick: v.quick.size, confirmAdditional: v.confirm.size }))
  assert.ok(qc.some(s=>s.confirmAdditional > 0)); assert.ok(qc.every(s=>s.quick === 16 && (s.confirmAdditional === 0 || s.confirmAdditional === 16)), "Q=16; C=32 must reuse Q and add only 16 new games")
  assert.equal(observed.games, ledger.totals.gamesSettled)
  assert.ok(observed.actions > 0); assert.equal(observed.solver, 0)
  if (v4) for (const key of ["bucketRerolls", "open", "convert", "close", "convertEdges", "closeEdges", "tacticalRuleHits"] as const) assert.ok(observed[key] > 0, `${arm}: missing runtime witness ${key}`)
  else assert.equal(observed.bucketRerolls + observed.close + observed.tacticalRuleHits + observed.defeatReplacements, 0)
  const checkpoints = []
  for (const generation of [0, 1, 2]) {
    const cp = await read(join(dir, `checkpoint-g${generation}.json`))
    const path = local(dir, cp.ratedPath)
    const mf = await read(path)
    const folder = dirname(path)
    const layers = [{ route: "general", plan: await read(local(folder, mf.generalPlan)) }]
    assert.equal(behaviorIdOf(layers, config.runConfig), cp.behaviorId)
    for (const s of mf.singles) layers.push({ route: `single:${s.label}`, plan: await read(local(folder, s.planRef)) })
    assert.equal(behaviorIdOf(layers, config.runConfig), cp.ratedHash)
    assert.equal(cp.ratedPhase, generation < 2 ? "general" : "published")
    if (generation === 2) assert.equal(layers.length, 2)
    const { portfolio: rated } = await loadPortfolioWithValidation(cp.ratedPath)
    const routing: Record<string, number> = {}
    const pairKeys = new Set<string>()
    const ratingPool = pool.pools.find((p:{id:string})=> p.id === `V${generation}`)!
    const seeds: number[] = ratingPool.rawSeeds.slice(0, config.crn.gamesPerOpponentPerRound / 2)
    for await (const f of files(join(dir, `g${generation}/rating`))) {
      if (basename(f) !== "plan_trace.json") continue
      const t: PlanTraceFile = await read(f)
      const opponentDeck = t.deckCodes![1 - t.side]
      assert.equal(t.seedPool?.poolId, `V${generation}`, f)
      assert.ok(t.seed !== null && seeds.includes(t.seed!), f)
      assert.ok([0,1].includes(t.side), f)
      const crnKey = `${opponentDeck}:${t.seed}:${t.side}`
      assert.ok(!pairKeys.has(crnKey), `duplicate seed/seat/roster: ${f}`); pairKeys.add(crnKey)
      const single = rated.singles.find(s => s.opponentDeckCode === opponentDeck)
      const route = single ? `single:${single.label}` : "general-only"
      assert.equal(t.portfolioId, rated.portfolioId, `rating ran a different portfolio: ${f}`)
      assert.equal(t.routing, route, f)
      assert.equal(t.executedPlanId, single?.planId ?? rated.generalId, f)
      routing[route] = (routing[route] ?? 0) + 1
    }
    assert.equal(Object.values(routing).reduce((a,b)=>a+b,0), config.crn.gamesPerOpponentPerRound * 3)
    if (generation === 2) assert.equal(Object.keys(routing).length, 2)
    checkpoints.push({ generation, id: cp.behaviorId, rated: cp.ratedHash, phase: cp.ratedPhase, portfolioId: rated.portfolioId, routing, crnKeys:[...pairKeys].sort() })
  }
  assert.equal(samples.length, http.requests.length)
  assert.deepEqual(transcriptCounts, counts)
  const shadow = await shadowCacheLedger(join(evidenceDir, `${arm}-shadow-ledger`), samples, http.endpoint)
  const source = plans.find(p=>p.origin === "author")!.file
  const sourceManifest = await read(join(root, source))
  const controlled = v4 ? { source, ...await probeStage1(await read(join(root, dirname(source), sourceManifest.generalPlan))) } : null
  return { arm, controlled, shadow, registration: freeze.sha256, poolSha256: receipt.poolSha256, stageRequests: counts, stageTranscripts: transcriptCounts, totals: ledger.totals, openReservations: ledger.open.length, transcript: cost, quickConfirmReuse: qc, plans, observed, examples, checkpoints, gate: training.lastGate }
}
export async function auditPair(root: string, evidenceDir = root) {
  const output = resolve(import.meta.dirname, "../../../../output")
  for (const target of [root, evidenceDir]) {
    assert.equal(dirname(resolve(target)), output)
    assert.match(basename(target), /^v4-route-a-smoke-[A-Za-z\d_-]+$/)
  }
  const [v3, v4] = await Promise.all([audit(root, evidenceDir, false), audit(root, evidenceDir, true)])
  assert.equal(v3.registration, v4.registration); assert.equal(v3.poolSha256, v4.poolSha256)
  assert.deepEqual(v3.checkpoints.map(c=>c.crnKeys), v4.checkpoints.map(c=>c.crnKeys))
  const ids = new Set(v3.plans.map(p => p.id))
  assert.ok(v4.plans.every(p => !ids.has(p.id)), "cross-arm candidate identity collision")
  return { schema: "v4-route-a-smoke/1", passed: true, scope: "Loopback scripted model, real evolution/games. Engineering evidence only; no held-out experiment or quality claim.", arms: [v3, v4] }
}
