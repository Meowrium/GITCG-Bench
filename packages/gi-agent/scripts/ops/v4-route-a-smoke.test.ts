// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from "vitest"
import { spawnSync } from "node:child_process"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { mkdtemp } from "node:fs/promises"
import { shadowCacheLedger } from "./v4-route-a-smoke-pricing.js"
import { probeStage1 } from "./v4-route-a-smoke-probes.js"
import { checkLedger } from "./v4-route-a-smoke-audit.js"
import { developmentPools } from "./v4-route-a-smoke.js"
import { generalScript, crossover } from "./v4-route-a-smoke-replies.js"
import { behaviorIdOf, planFeaturesPresentIn } from "../../src/runtime/plan-oneshot/evolution/v4-behavior-id.js"
import { generalStageCoverageIssues } from "../../src/runtime/plan-oneshot/v4-stage-gate.js"
import { verifyCrossoverPayload } from "../../src/runtime/plan-oneshot/evolution/v3-population-operators.js"
import type { BudgetLedgerState } from "../../src/runtime/plan-oneshot/evolution/v3-budget.js"

// Production E2E runs separately because it persists both complete (>600 games) runs.
describe("route A smoke — frozen mock contracts", () => {
  it("allocates only reproducible E/V blocks with the actual production rotations", () => {
    const cfg = developmentPools()
    expect(cfg).toEqual(developmentPools())
    expect(cfg.pools.map(p => p.id)).toEqual(["E0", "V0", "E1", "V1", "E2", "V2"])
    for (const rot of cfg.rotation!) expect(cfg.pools.find(p => p.id === rot.evidencePoolId)!.rawSeeds).toEqual(cfg.pools.find(p => p.id === rot.ratingPoolId)!.rawSeeds)
  })
  for (const v4 of [false, true]) it(`produces verifiable two-parent crossover with V4=${v4}`, () => {
    const [a,b] = [0,1].map(i => JSON.parse(generalScript(v4, i)[2]!.content).plan)
    const child = JSON.parse(crossover(a,b).content)
    expect(verifyCrossoverPayload({ child, parentA: { planId: "a", plan: a }, parentB: { planId: "b", plan: b }, evolutionV4: v4 })).toEqual([])
    const layers = [{ route: "general", plan: child.plan }]
    expect(behaviorIdOf(layers)).not.toBe(behaviorIdOf([{route:"general", plan:a}]))
    if (v4) {
      expect(generalStageCoverageIssues(child.plan)).toEqual([])
      expect(planFeaturesPresentIn(layers)).toEqual(["handPolicy","initiativeEarlyEnd","intentPhaseClass","onDefeatChooseActive","rerollBuckets","tacticalPredicates"])
    } else expect(planFeaturesPresentIn(layers)).toEqual([])
  })
  it("rejects a mesh whose declared conversion and close intents cannot run after R1", () => {
    const plan = JSON.parse(generalScript(true,0)[2]!.content).plan
    for (const node of plan.intents) {
      node.entry_when = [{field:"round",op:"==",value:1}]
      for (const edge of node.next ?? []) edge.condition = [{field:"round",op:"==",value:1}]
    }
    expect(generalStageCoverageIssues(plan).some(i=>i.message.includes("after round 1"))).toBe(true)
  })
  it("runs the actual V4 defeat and hand rules against a controlled public fixture", async () => {
    const plan = JSON.parse(generalScript(true,0)[2]!.content).plan
    const proof = await probeStage1(plan)
    expect(proof.hand.blockedAfterDeadline).toBe(true)
    expect(proof.defeat.trace.defeatReplacement?.source).toBe("onDefeatChooseActive")
  })
  it("rejects a foreign hostname, wrong port and off-route paths before dispatch", { timeout: 60_000 }, () => {
    const code = `const net = require('node:net'), assert = require('node:assert/strict'); for (const url of ['http://127.0.0.1:8012/chat/completions', 'http://localhost:8011/chat/completions', 'http://127.0.0.1:8011/anything']) assert.throws(() => fetch(url), /smoke blocked/); assert.throws(() => net.connect({host:'localhost',port:8011}), /smoke blocked/)`
    const r = spawnSync(process.execPath, ["--require", join(import.meta.dirname,"v4-route-a-smoke-network.cjs"), "-e", code], { encoding: "utf8", env: { ...process.env, OPENAI_BASE_URL:"http://127.0.0.1:8011" } })
    expect(r.stderr).toBe(""); expect(r.status).toBe(0)
  })
  it("replays uncached reservation and discounted settlement through the real ledger, without HTTP", async () => {
    const dir = await mkdtemp(join(tmpdir(), "v4-smoke-price-test-"))
    const price = await shadowCacheLedger(join(dir,"ledger"), [{source:"test:1",usage:{prompt_tokens:1000,completion_tokens:1000,prompt_cache_hit_tokens:750,prompt_cache_miss_tokens:250}}],"http://127.0.0.1:1")
    expect(price.fullPriceCny).toBe(0.01); expect(price.cacheAwareCny).toBe(0.00853); expect(price.nextReservationRefused).toBe("call-limit")
  })
  it("fails closed on dangling reservations before calling the run complete", () => {
    expect(() => checkLedger({open:[{}]} as BudgetLedgerState,1)).toThrow(/unclosed reservations/)
  })
})
