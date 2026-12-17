// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from 'node:assert/strict'
import { DEFAULT_ASSETS_MANAGER } from '@gi-tcg/assets-manager'
import getData from '@gi-tcg/data'
import { buildSkillOwnerIndex } from '../../src/runtime/plan-oneshot/action-ref-provenance.js'
import { buildCardFaceTable } from '../../src/runtime/plan-oneshot/card-face-table.js'
import { runAgentLoop } from '../../src/runtime/plan-oneshot/cli/agent-loop.js'
import { extractJson } from '../../src/runtime/plan-oneshot/cli/llm.js'
import { populationThoughtSummaryIssues } from '../../src/runtime/plan-oneshot/cli/population-author-note.js'
import { authorValidationOptions, parseArgs, prepareCandidate } from '../../src/runtime/plan-oneshot/cli/run-plan-author.js'
import { validateRouteCompareV3Command } from '../../src/runtime/plan-oneshot/cli/v2-route-compare.js'
import type { V3ConfigV1 } from '../../src/runtime/plan-oneshot/evolution/v3-config.js'
import { checkDiscardBurn, lintIssueLines, lintPlan, shouldFeedBackDiscardBurn, shouldFeedBackLint } from '../../src/runtime/plan-oneshot/fields-lint.js'
import type { GamePlanV1 } from '../../src/runtime/plan-oneshot/game-plan-v1.js'
import { v4StageGateIssues } from '../../src/runtime/plan-oneshot/v4-stage-gate.js'
import { validateGamePlan } from '../../src/runtime/plan-oneshot/validate.js'

// These fields are the ONLY transcript data needed, never reasoningContent, usage or credentials.
export interface Row {
  turn: number
  raw: string
  command: string | null
  feedback?: string
  responseEvents?: string[]
  finishReason?: string
}

/** A fixture edit, not a permissive parser. Refuse overwrites or unexpected command shapes. */
export function nestFallback(raw: string): string {
  const cmd = extractJson(raw) as { action: string, plan: Record<string, unknown>, fallback: unknown }
  assert.deepEqual(Object.keys(cmd).sort(), ['action', 'fallback', 'plan'])
  assert.equal(cmd.action, 'draft')
  assert(!Object.hasOwn(cmd.plan, 'fallback'))
  return JSON.stringify({ action: cmd.action, plan: { ...cmd.plan, fallback: cmd.fallback } })
}

/** No author CLI main(), no model, no artifact writes. Use the same static checks and
 * keep advisory/lint retry verdicts separate from command parsing and hard plan validity. */
export async function replayAuthor(rows: Row[], config: V3ConfigV1, single?: { opponentCode: string, general: GamePlanV1 }) {
  const args = parseArgs(['--deck', config.deckCode, ...(single ? ['--opponent-deck', single.opponentCode, '--general-plan', 'in-memory'] : ['--unknown']),
    '--out', 'in-memory', '--game-version', config.gameVersion, '--model', 'offline', '--max-tokens', '10000', '--evolution-v3', '--evolution-v4'])
  if (single) args.generalPlan = single.general
  const data = getData(args.gameVersion)
  const deck = DEFAULT_ASSETS_MANAGER.decode(args.deck)
  const cardVocabulary = { entities: data.entities, versionLabel: config.gameVersion, versionUnknown: false }
  const ctx = { deck, data, cardVocabulary, ...(single && { opponentDeck: DEFAULT_ASSETS_MANAGER.decode(single.opponentCode) }) }
  const lintCtx = { deck, cardFace: buildCardFaceTable({ gameVersion: args.gameVersion }), cardKindOf: (id: number) => data.entities.get(id)?.type ?? null }
  const routeDomain = { characterDefIds: deck.characters, cardDefIds: deck.cards, cardVocabulary, skillOwner: buildSkillOwnerIndex(data),
    skillDefIds: deck.characters.flatMap(id => data.characters.get(id)!.skills.map(s => s.id)),
    characterEnergyMax: new Map(deck.characters.map(id => [id, data.characters.get(id)!.varConfigs.maxEnergy!.initialValue])) }
  const checks: { turn: number, issues: string[], dropped: number, warnings: number, feedback: 'burn' | 'lint' | null }[] = []
  let replies = 0, lintRetries = 0, burnRetries = 0
  const outcome = await runAgentLoop<GamePlanV1>({
    label: 'author', system: '', initialUser: '', maxTurns: args.turns, moduleBudget: 0, perTurnModuleLimit: 0,
    llm: { maxTokens: args.maxTokens, temperature: 0, thinking: false, stream: false },
    responder: async () => {
      assert(replies < rows.length, 'transcript exhausted')
      const { raw, finishReason } = rows[replies++]!
      return { content: raw, finishReason }
    },
    resolveModules: async () => { throw new Error('unexpected module request') },
    applyRouteCompare: async payload => validateRouteCompareV3Command(payload, routeDomain),
    check: (action, payload, pos, th) => {
      const { plan, dropped } = prepareCandidate(payload, args, ctx)
      const validation = validateGamePlan(plan, ctx, authorValidationOptions(args))
      const issues = [...validation.issues, ...v4StageGateIssues(plan, !single)].map(i => `${i.path}: ${i.message}`)
      const row: (typeof checks)[number] = { turn: pos!.turn, issues, dropped: dropped.length, warnings: 0, feedback: null }
      checks.push(row)
      if (issues.length) return { ok: false, issues }
      const lint = lintPlan(plan, lintCtx, { repetition: args.compressionPrompt === 'on', evolutionV3: true })
      row.warnings = lint.length
      const burn = checkDiscardBurn(plan, lintCtx)
      if (pos!.remaining > 0 && shouldFeedBackDiscardBurn(burn, burnRetries)) {
        burnRetries++
        row.feedback = 'burn'
        return { ok: false, issues, advisoryIssues: burn.issues, lintFindings: lint }
      }
      if (pos!.remaining > 0 && shouldFeedBackLint(lint, lintRetries, args.repair)) {
        lintRetries++
        row.feedback = 'lint'
        return { ok: false, issues, advisoryIssues: lintIssueLines(lint), lintFindings: lint }
      }
      // The single forwards its General's accepted note. General author must supply its own.
      if (action === 'final' && !single) issues.push(...populationThoughtSummaryIssues(th))
      return { ok: issues.length === 0, issues, result: plan, lintFindings: lint }
    },
  })
  return { outcome, replies, checks }
}
