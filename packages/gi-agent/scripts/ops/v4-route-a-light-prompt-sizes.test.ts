// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

import { describe, expect, it } from 'vitest'
import { authorSystemPromptFor, buildReflectSystemPrompt } from '../../src/runtime/plan-oneshot/cli/plan-prompts.js'
import { defaultV3OperatorPrompts } from '../../src/runtime/plan-oneshot/evolution/v3-population-operators.js'
import { promptSizes } from './v4-route-a-light-prompt-sizes.js'

const protocol = { moduleBudget: 12, perTurnModules: 4, maxTurns: 9 }
const author = (turns: number, v4: boolean) => authorSystemPromptFor({ ...protocol, turns, candidates: undefined, strategyForm: 'v2', compressionPrompt: 'on', evolutionV3: true, evolutionV4: v4 })

describe('Route A offline prompt repair', () => {
  it('keeps every assembled legacy system prompt at its pre-repair UTF-8 digest', () => {
    const snapshots = promptSizes(false)
    const pins = { author: '01d91633674258a3', oneShot: '2144ad147b030d4e', candidates: '94ebee606535c74a', reflect: 'ea976639d3b56eb4', reflectPatch: 'bfca56ab19590843', rewrite: '303202a4fe79844b', crossover: '8f48f01a8702b25c', metaInsight: '0bed33d6715ec400', insightMapping: '412a08ebbef97a30' }
    expect(Object.fromEntries(Object.entries(snapshots).map(([k, v]) => [k, v.sha256.slice(0, 16)]))).toEqual(pins)
  })

  it('bounds each V4 prompt independently; only crossover may grow, by at most 256 bytes', () => {
    const before = { author: 102076, oneShot: 96619, candidates: 99091, reflect: 98253, reflectPatch: 142228, rewrite: 83519, crossover: 7065, metaInsight: 2941, insightMapping: 6183 }
    const snapshots = promptSizes(true)
    for (const [k, bytes] of Object.entries(before)) expect(snapshots[k].bytes, k).toBeLessThanOrEqual(bytes + (k === 'crossover' ? 256 : 0))
  })

  it('limits the full-plan command example to agentic V4 authors, not crossover or one-shot', () => {
    const label = 'Envelope example (shape only): '
    const example = author(9, true).split(label)[1]?.split('. Fill the complete tree.')[0]
    expect(example).toBeDefined()
    expect(JSON.parse(example!)).toEqual({ action: 'draft', plan: { intents: [], rules: [], fallback: { policy: 'conservative' } } })
    for (const s of [author(1, true), author(9, false), defaultV3OperatorPrompts({ evolutionV4: true }).crossover]) expect(s).not.toContain(label)
  })

  it('presents the four choice-changing facts and allows parallel openings without imposing them on Single', () => {
    const reflective = buildReflectSystemPrompt(true, protocol, false, 'engine-only', 'on', 'on', [], 'off', 'off', true, true)
    const { crossover, insightMapping } = defaultV3OperatorPrompts({ evolutionV4: true })
    for (const surface of [author(9, true), reflective, crossover]) {
      for (const phrase of ['flipping a public fact', 'self.active.canAct', 'opponent.characters.withAura.cryo.count', 'opponent.nextActive.hp', 'endPhase.ifBothEndNow.opponent.active.projectedHp', 'parallel opening axes', "Singles need not duplicate General's stage graph"]) expect(surface).toContain(phrase)
    }
    for (const phrase of ['keep an unscoped fallback', 'mark the mixed `opening` novel', 'complete `predictions`', 'entry_priority:600', 'never claim `selectCard`', '200–300 measured words']) expect(crossover).toContain(phrase)
    expect(insightMapping).not.toContain('mark the mixed `opening` novel')
  })
})
