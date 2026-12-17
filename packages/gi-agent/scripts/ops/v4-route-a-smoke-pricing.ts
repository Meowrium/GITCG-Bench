// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

/** No HTTP is performed. Replay recorded usage into a *separate* ledger with an illustrative tariff. */
import assert from "node:assert/strict"
import { mkdir } from "node:fs/promises"
import { BudgetLedger } from "../../src/runtime/plan-oneshot/evolution/v3-budget.js"
import { V3_SMOKE_DEFAULT_MODEL as model } from "./v3-smoke-inputs.js"

type Usage = {prompt_tokens: number; completion_tokens: number; prompt_cache_hit_tokens: number; prompt_cache_miss_tokens: number}
export interface CacheSample { source: string; usage: Usage }
const pricing = { inputCnyPerMillionTokens: 2, cachedInputCnyPerMillionTokens: 0.04, outputCnyPerMillionTokens: 8 }
const micro = (n: number) => Math.round(n * 1e6)
export async function shadowCacheLedger(dir: string, samples: CacheSample[], endpoint: string) {
  assert.match(endpoint, /^http:\/\/127\.0\.0\.1:\d+$/)
  assert.ok(samples.some(s => s.usage.prompt_cache_hit_tokens > 0), "cache discount requires a real transcript with a hit")
  await mkdir(dir) // exclusive; never append to a previous replay
  const ledger = await BudgetLedger.init({ dir, pricing: { [model]: pricing }, allowedModels: [model], maxCalls: samples.length })
  const rows = []
  let fullPrice = 0
  for (const {source, usage} of samples) {
    const p = usage.prompt_tokens, c = usage.completion_tokens, h = usage.prompt_cache_hit_tokens, m = usage.prompt_cache_miss_tokens
    assert.ok([p,c,h,m].every(n => Number.isInteger(n) && n >= 0) && p > 0 && c > 0)
    assert.equal(h + m, p)
    // Cap the replay at the known amounts to isolate the effect of pricing, not token estimation.
    const reservation = await ledger.reserveCall({ model, endpoint, inputTokensUpperBound: p, maxOutputTokens: c })
    assert.ok(reservation.ok)
    assert.equal(micro(reservation.cny), Math.round(2 * p + 8 * c))
    const settlement = await ledger.settleCall(reservation.reservationId, usage, { responseModel: model })
    assert.equal(micro(settlement.chargedCny), Math.round(2 * m + 0.04 * h + 8 * c))
    fullPrice += micro(reservation.cny)
    rows.push({ source, usage, reservationCny: reservation.cny, settlementCny: settlement.chargedCny })
  }
  const refused = await ledger.reserveCall({ model, endpoint, inputText: "shadow limit check", maxOutputTokens: 1 })
  assert.ok(!refused.ok && refused.reason === "call-limit")
  const snapshot = await ledger.snapshot()
  assert.equal(snapshot.openCalls, 0); assert.equal(snapshot.totals.callsSettled, samples.length)
  assert.ok(micro(snapshot.totals.cnySpent) < fullPrice)
  return { kind: "offline-shadow-price-not-billed", pricing, fullPriceCny: fullPrice / 1e6, cacheAwareCny: snapshot.totals.cnySpent, nextReservationRefused: refused.reason, rows }
}
