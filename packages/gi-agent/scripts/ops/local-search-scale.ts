// Copyright (C) 2026 Piovium Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

import '@gi-tcg/core/builder'
import { deriveGameSeeds } from '@gi-tcg/core'
import getData from '@gi-tcg/data'
import { DEFAULT_ASSETS_MANAGER } from '@gi-tcg/assets-manager'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runPlanBatch, type PlanBatchConfig } from '../../src/runtime/plan-oneshot/batch-runner.js'
import { chatCompletion } from '../../src/runtime/plan-oneshot/cli/llm.js'
import { authorSystemPrompt, reflectSystemPrompt } from '../../src/runtime/plan-oneshot/cli/plan-prompts.js'
import { v3OwnDeckFaces } from '../../src/runtime/plan-oneshot/cli/run-plan-author.js'
import { BudgetLedger, type BudgetCallTranscript } from '../../src/runtime/plan-oneshot/evolution/v3-budget.js'
import type { GamePlanV1, LocalSearchV1 } from '../../src/runtime/plan-oneshot/game-plan-v1.js'
import { applyReflectLineage } from '../../src/runtime/plan-oneshot/plan-lineage.js'
import { applyPlanPatch, parsePlanPatchCommand } from '../../src/runtime/plan-oneshot/plan-patch.js'
import type { PlanTraceFile } from '../../src/runtime/plan-oneshot/trace.js'
import {
  autoRepairPlan,
  computePlanId,
  normalizePlanNumericFields,
  validateGamePlan,
} from '../../src/runtime/plan-oneshot/validate.js'
import { guardLoopback } from './stage1-frozen-mock.js'
import { checkInputs, json, MOCK, PKG, POLICY, RATING, save, sha } from './stage1-frozen-design.js'
import { devSeedsOf, FROZEN_GAME_VERSION, WARMUP_SEEDS } from './v4-turn-solver-pairing.js'

const SCHEMA = 'local-search-scale/1'
const OUT_REL = 'output/local-search-scale-01'
const ROUNDS = ['r0', 'r1', 'r2', 'r3', 'r4'] as const
const ARMS = ['control', 'treatment'] as const
type RoundId = typeof ROUNDS[number]
type ArmId = typeof ARMS[number]
type DeckId = 'leilang' | 'train' | 'pub-a' | 'pub-b'
type RatingArmKey = 'control_r0' | 'control_r4' | 'treatment_r0' | 'treatment_r4'

export interface DeckSpec {
  readonly id: DeckId
  readonly label: string
  readonly has330002: boolean
  readonly deckCode: string
  readonly refPlanPath: string
  readonly expectedRefPlanId: string
}

export const DECK_ROSTER: readonly DeckSpec[] = [
  {
    id: 'leilang',
    label: '雷狼 (Razor/Chongyun/Beidou)',
    has330002: true,
    deckCode: 'AVCw5QQOAWDg5kAPBEAA9JcPCVBw9b0PDGGQAsoQDDGgA9YQDbFgDNkQDcGQENsRDgAA',
    refPlanPath: 'output/tournament-v40-flash-r4-20261105/portfolios/deepseek-flash/v4.0/7/plans/general.r0.json',
    expectedRefPlanId: 'f7ee59b9e1d0',
  },
  {
    id: 'train',
    label: '水债 (Oceanid/Fischl/Agent)',
    has330002: false,
    deckCode: 'BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB',
    refPlanPath: 'output/v3-formal-multigen-crn32-20261206-153626/refs/train.r0.json',
    expectedRefPlanId: 'd2ab02ed1480',
  },
  {
    id: 'pub-a',
    label: '火刻 (Bennett/Klee/Keqing)',
    has330002: true,
    deckCode: 'ATAw4xwOAUBg5E8OBNDw7ZAPCRAA8ZcPCUBw9LwPC1DA9cgPDGCA9skQDLGQC9sRDjAA',
    refPlanPath: 'output/v3-formal-multigen-crn32-20261206-153626/refs/pub-a.r0.json',
    expectedRefPlanId: '7092429d5b35',
  },
  {
    id: 'pub-b',
    label: '水凝 (Barbara/Mona/Ningguang)',
    has330002: false,
    deckCode: 'AZGxyisOAaGR4mcPCBGh43sPCiHR954QDIEx+rQQDNGx/7wRDKLBDL0RDbJxEMgRDfEB',
    refPlanPath: 'output/v3-formal-multigen-crn32-20261206-153626/refs/pub-b.r0.json',
    expectedRefPlanId: '2fa71fbc5ee0',
  },
]

export const EVIDENCE_SEEDS = Array.from({ length: 4 }, (_, i) => 1_900_000_001 + i)
export const RATING_SEEDS = Array.from({ length: 16 }, (_, i) => 1_910_000_001 + i)
export const MOCK_EVIDENCE_SEEDS = [1_920_000_001]
export const MOCK_RATING_SEEDS = [1_920_000_002]

const PRIOR_RECENT_SEEDS = [
  ...Array.from({ length: 16 }, (_, i) => 1_810_000_001 + i),
  ...Array.from({ length: 8 }, (_, i) => 1_850_000_001 + i),
  ...Array.from({ length: 16 }, (_, i) => 1_860_000_001 + i),
  1_870_000_001,
  1_870_000_002,
]

const SCALE_POLICY = {
  model: POLICY.model,
  endpoint: POLICY.endpoint,
  pricing: POLICY.pricing,
  temperature: POLICY.temperature,
  modelSeed: POLICY.modelSeed,
  maxOutputTokens: 65_536,
  thinking: true,
  reasoningEffort: 'max' as const,
  timeoutMs: 1_200_000,
  maxDraftAttempts: 6,
  maxReflectAttempts: 3,
  maxCallsPerDeck: 56,
  maxOpsPerPatch: 8,
  maxRepairFeedbackBytes: 1200,
}

const data = getData(FROZEN_GAME_VERSION)
const mean = (xs: readonly number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)

function bootstrap95(xs: readonly number[]) {
  if (xs.length === 0) return [0, 0] as const
  let state = 20261210
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 2 ** 32
  }
  const draws = Array.from({ length: 10_000 }, () => mean(xs.map(() => xs[Math.floor(next() * xs.length)]!))).sort((a, b) => a - b)
  return [draws[249]!, draws[9749]!] as const
}

function allDerivedSeeds(raws: readonly number[]): Set<number> {
  const s = new Set<number>()
  for (const r of raws) {
    s.add(r)
    const { dice, search, shuffle, policy } = deriveGameSeeds(r).seeds
    s.add(dice).add(search)
    for (const x of shuffle) s.add(x)
    for (const x of policy) s.add(x)
  }
  return s
}

export async function verifyScaleInputs() {
  await checkInputs()
  const ev = allDerivedSeeds(EVIDENCE_SEEDS)
  const rt = allDerivedSeeds(RATING_SEEDS)
  const mk = allDerivedSeeds([...MOCK_EVIDENCE_SEEDS, ...MOCK_RATING_SEEDS])
  const hist = allDerivedSeeds([...RATING, ...MOCK, ...WARMUP_SEEDS, ...devSeedsOf(), ...PRIOR_RECENT_SEEDS])
  for (const x of ev) {
    assert.ok(!rt.has(x) && !mk.has(x) && !hist.has(x), `seed collision on evidence seed stream ${x}`)
  }
  for (const x of rt) {
    assert.ok(!mk.has(x) && !hist.has(x), `seed collision on rating seed stream ${x}`)
  }
  for (const x of mk) {
    assert.ok(!hist.has(x), `seed collision on mock seed stream ${x}`)
  }
  for (const deck of DECK_ROSTER) {
    const decoded = DEFAULT_ASSETS_MANAGER.decode(deck.deckCode)
    assert.equal(decoded.cards.length, 30, `invalid card count for ${deck.id}`)
    const refPlan = JSON.parse(await readFile(resolve(PKG, deck.refPlanPath), 'utf8')) as GamePlanV1
    assert.equal(refPlan.planId, deck.expectedRefPlanId, `ref planId mismatch for ${deck.id}`)
  }
}

const LOCAL_SEARCH_SPEC = [
  '## Declarative Zero-Omniscience `localSearch` Component (Treatment Only)',
  '- You MAY include / revise a top-level `"localSearch"` object on `GamePlanV1` using Strictly Public Lookahead (`openPublicCloneFromView`); hidden opponent hand/deck are never read.',
  '- Required keys on `localSearch`: `enabled` (boolean), `triggers` (non-empty subset of `"on_action" | "on_rule_match" | "on_fallback" | "on_dice_producer"`), `maxDepth` (int 1..3), `beamWidth` (int 1..4), `maxNodes` (int 1..24), `leafWeights` (object with >=1 numeric weight in `[-1000, 1000]`).',
  '- Optional keys on `localSearch`: `when` (`WhenConditionV1[]`), `maxSearchesPerGame` (int 1..16, default 8), `fastChainLimit` (int 0..2), `includeOpponentReply` (boolean; top-2 leaves only), `overrideMargin` (number >= 0), `candidateKinds` (subset of `"useSkill" | "playCard" | "switchActive" | "elementalTuning" | "declareEnd"`), `pruning` (`skipWastedDiceProducers`, `pruneUselessTuning`, `noImmediateSwitchBack`).',
  '- `leafWeights` keys: `hpDiff`, `killDiff`, `energyDiff`, `shieldDiff`, `summonDiff`, `supportDiff`, `diceDiff`, `alignedDiceDiff`, `handDiff`, `oppAuraBonus`, `wastedDicePenalty` (**MUST be >= 0**, subtracted per leftover die on `declaredEnd` without Liben `322008` or unspent producer dice), `diceGainUtilizationBonus`.',
  '- Override threshold: a candidate overrides the rule/fallback choice only if its backed-up leaf score exceeds baseline by strictly `> overrideMargin`. Whenever a candidate overrides a rule, `sets`/`setsTurn` on that rule are suppressed.',
].join('\n')

const PATCH_PROTOCOL_ADDENDUM = [
  '## Single-Tree Patch Protocol (`r1`–`r4` Output Format)',
  '- Output STRICTLY a JSON patch command object with top-level key `"ops"` (1..8 ops, no markdown fences outside JSON):',
  '  `{"ops":[ ... ]}`',
  '- **Do NOT include a `"layer"` key on any op** (this is a single `GamePlanV1` tree, not a two-layer portfolio).',
  '- Rule refs: `"global:<priority>"` or `"phase:<phaseId>:<priority>"`. Allowed `position` in `add`: `"start"`, `"end"`, `{"before":"global:20"}`, or `{"after":"global:10"}`.',
  '- Allowed ops:',
  '  - `{"op":"revise","ruleRef":"global:10","when":[...],"then":{...},"reason":"..."}`',
  '  - `{"op":"add","scope":"global","position":"end","when":[...],"then":{...},"reason":"..."}` (`scope` is `"global"` or an existing `phaseId`)',
  '  - `{"op":"remove","ruleRef":"global:10","reason":"..."}`',
  '  - `{"op":"set_fallback","policy":"conservative"|"baseline"|"declare_end","reason":"..."}`',
  '  - `{"op":"revise_opening","section":"chooseActive"|"mulligan"|"reroll","entries":[...],"reason":"..."}`',
  '  - `{"op":"revise_budget","perTurn":null|[...],"reason":"..."}`, `{"op":"revise_values","values":null|{...},"reason":"..."}`, `{"op":"revise_roles","roles":null|{...},"reason":"..."}`',
].join('\n')

function buildAuthorSystem(arm: ArmId): string {
  const base = authorSystemPrompt('on', 'on', 'v1')
  const guard = arm === 'control'
    ? '\n\n## Control Constraint\n- Do NOT emit a top-level `"localSearch"` key. Write standard `GamePlanV1` rules, phases, opening, and fallback only. Output a single valid `GamePlanV1` JSON object only.'
    : `\n\n${LOCAL_SEARCH_SPEC}\n- In this treatment arm, include a carefully tuned top-level \`"localSearch"\` object inside your drafted \`GamePlanV1\` JSON alongside your rules/opening/fallback. Output a single valid \`GamePlanV1\` JSON object only.`
  return `${base}${guard}`
}

async function buildAuthorUser(deck: DeckSpec, arm: ArmId): Promise<string> {
  process.env.GI_TCG_AUTHOR_ASSETS ??= 'repository'
  const deckFaces = await v3OwnDeckFaces(deck.deckCode, FROZEN_GAME_VERSION)
  return [
    `# Target Deck: ${deck.id} (${deck.label})`,
    `Share code: \`${deck.deckCode}\`, Game version: \`${FROZEN_GAME_VERSION}\`, Opponent: \`unknown_deck\`.`,
    '',
    deckFaces,
    '',
    `Write a complete, strong \`GamePlanV1\` JSON for \`unknown_deck\` matchup.`,
    `- Set \`"version": "GamePlanV1"\`, \`"context": {"deckCode":"${deck.deckCode}","opponent":{"kind":"unknown_deck"},"gameVersion":"${FROZEN_GAME_VERSION}"}\`.`,
    arm === 'treatment'
      ? '- Co-author an initial `"localSearch"` component tailored to this deck alongside your opening/phases/rules/fallback.'
      : '- Do NOT include `"localSearch"`. Express all tactics purely through opening/phases/rules/fallback.',
    '- In `then.discard.prefer`, NEVER quote numeric defIds: use unquoted integers like `[332004, 332005, "*"]`. Keep internal reasoning concise so the complete JSON finishes well within output token limits.',
    '- Output strictly valid JSON only.',
  ].join('\n')
}

function buildReflectSystem(arm: ArmId): string {
  const base = reflectSystemPrompt('engine-only', 'on', 'on')
  const armSpec = arm === 'control'
    ? '\n- **Control Arm Constraint**: `revise_local_search` is NOT allowed in this arm. Refine the rules, phases, opening, and fallback using the allowed single-tree patch ops only.'
    : `\n- **Treatment Arm Extra Op**: \`{"op":"revise_local_search","localSearch":{...}|null,"reason":"..."}\` replaces or removes top-level \`localSearch\`.\n\n${LOCAL_SEARCH_SPEC}`
  return `${base}\n\n${PATCH_PROTOCOL_ADDENDUM}${armSpec}`
}

interface ScaleGameRow {
  arm: ArmId
  armTag: string
  pool: 'evidence' | 'rating'
  opponent: DeckId
  seed: number
  seat: 0 | 1
  score: number
  rounds: number
  actionCount: number
  fallbackCount: number
  matchedRules: Record<string, number>
  thenMissRules: Record<string, number>
  lsTriggerCount: number
  lsRanCount: number
  lsOverrideCount: number
  lsTotalNodes: number
  lsTotalDurationMs: number
  lsTransitions: Record<string, number>
  covenantCasts: number
  covenantEndNoLiben: number
  sampleOverrides: Array<{ round: number; trigger: string; baseline: string; chosen: string; margin: number | null }>
}

function actionLabel(e: PlanTraceFile['entries'][number]): string {
  const c = e.chosen
  if (!c) return 'none'
  if (c.actionCase === 'playCard') return `playCard:${c.cardDefId ?? 0}`
  if (c.actionCase === 'useSkill') return `useSkill:${c.skillDefId ?? 0}`
  if (c.actionCase === 'switchActive') return `switchActive:${c.characterDefId ?? 0}`
  if (c.actionCase === 'elementalTuning') return `elementalTuning:${c.removedCardDefId ?? 0}`
  return c.actionCase
}

function analyzeTrace(
  trace: PlanTraceFile,
  arm: ArmId,
  armTag: string,
  pool: 'evidence' | 'rating',
  opponent: DeckId,
  seed: number,
  seat: 0 | 1,
  score: number,
  rounds: number,
): ScaleGameRow {
  const acts = trace.entries.filter(e => e.method === 'action')
  const matchedRules: Record<string, number> = {}
  const thenMissRules: Record<string, number> = {}
  const lsTransitions: Record<string, number> = {}
  const sampleOverrides: ScaleGameRow['sampleOverrides'] = []
  let fallbackCount = 0
  let lsTriggerCount = 0
  let lsRanCount = 0
  let lsOverrideCount = 0
  let lsTotalNodes = 0
  let lsTotalDurationMs = 0
  let covenantCasts = 0
  let covenantEndNoLiben = 0

  for (let i = 0; i < acts.length; i++) {
    const e = acts[i]!
    if (e.fallbackUsed) fallbackCount++
    if (e.matchedRule) {
      const k = `${e.matchedRule.scope === 'phase' ? `phase:${e.matchedRule.phaseId}` : 'global'}:${e.matchedRule.priority}`
      matchedRules[k] = (matchedRules[k] ?? 0) + 1
    }
    for (const tm of e.thenMiss ?? []) {
      thenMissRules[tm] = (thenMissRules[tm] ?? 0) + 1
    }
    const ls = e.localSearch
    if (ls) {
      if (ls.trigger) lsTriggerCount++
      if (ls.ran) {
        lsRanCount++
        lsTotalNodes += ls.nodesExpanded
        lsTotalDurationMs += ls.durationMs
      }
      if (ls.overridden) {
        lsOverrideCount++
        const k = `${ls.baselineActionCase} -> ${actionLabel(e)}`
        lsTransitions[k] = (lsTransitions[k] ?? 0) + 1
        if (sampleOverrides.length < 4) {
          sampleOverrides.push({
            round: e.round,
            trigger: ls.trigger ?? 'unknown',
            baseline: ls.baselineActionCase,
            chosen: actionLabel(e),
            margin: ls.margin,
          })
        }
      }
    }
    if (e.chosen?.actionCase === 'playCard' && e.chosen.cardDefId === 330002) {
      covenantCasts++
      const next = acts[i + 1]
      if (next && next.round === e.round && next.chosen?.actionCase === 'declareEnd') {
        let hasLiben = false
        try {
          const st = JSON.parse(e.stateSignature ?? '{}') as { player?: Array<{ support?: Array<{ definitionId?: number }> }> }
          const sups = st.player?.[trace.side]?.support ?? []
          hasLiben = sups.some(s => s.definitionId === 322008 || s.definitionId === 321011)
        } catch {
          // ignore
        }
        if (!hasLiben) covenantEndNoLiben++
      }
    }
  }

  return {
    arm,
    armTag,
    pool,
    opponent,
    seed,
    seat,
    score,
    rounds,
    actionCount: acts.length,
    fallbackCount,
    matchedRules,
    thenMissRules,
    lsTriggerCount,
    lsRanCount,
    lsOverrideCount,
    lsTotalNodes,
    lsTotalDurationMs,
    lsTransitions,
    covenantCasts,
    covenantEndNoLiben,
    sampleOverrides,
  }
}

function topCounts(rows: readonly ScaleGameRow[], pick: (r: ScaleGameRow) => Record<string, number>, limit = 10) {
  const agg: Record<string, number> = {}
  for (const r of rows) {
    for (const [k, v] of Object.entries(pick(r))) agg[k] = (agg[k] ?? 0) + v
  }
  return Object.entries(agg).sort((a, b) => b[1] - a[1]).slice(0, limit)
}

function summarizeRows(rows: readonly ScaleGameRow[]) {
  const actionCount = rows.reduce((s, r) => s + r.actionCount, 0)
  const fallbackCount = rows.reduce((s, r) => s + r.fallbackCount, 0)
  const lsRanCount = rows.reduce((s, r) => s + r.lsRanCount, 0)
  const lsTotalNodes = rows.reduce((s, r) => s + r.lsTotalNodes, 0)
  const lsTotalDurationMs = rows.reduce((s, r) => s + r.lsTotalDurationMs, 0)
  return {
    games: rows.length,
    scoreRate: mean(rows.map(r => r.score)),
    wins: rows.filter(r => r.score === 1).length,
    draws: rows.filter(r => r.score === 0.5).length,
    losses: rows.filter(r => r.score === 0).length,
    avgRounds: mean(rows.map(r => r.rounds)),
    actionCount,
    fallbackRate: actionCount > 0 ? fallbackCount / actionCount : 0,
    lsTriggerCount: rows.reduce((s, r) => s + r.lsTriggerCount, 0),
    lsRanCount,
    lsOverrideCount: rows.reduce((s, r) => s + r.lsOverrideCount, 0),
    meanNodesPerSearch: lsRanCount > 0 ? lsTotalNodes / lsRanCount : 0,
    meanMsPerSearch: lsRanCount > 0 ? lsTotalDurationMs / lsRanCount : 0,
    covenantCasts: rows.reduce((s, r) => s + r.covenantCasts, 0),
    covenantEndNoLiben: rows.reduce((s, r) => s + r.covenantEndNoLiben, 0),
    topMatchedRules: topCounts(rows, r => r.matchedRules, 10),
    topThenMissRules: topCounts(rows, r => r.thenMissRules, 8),
    topTransitions: topCounts(rows, r => r.lsTransitions, 10),
    byOpponent: Object.fromEntries(DECK_ROSTER.map(op => {
      const sub = rows.filter(r => r.opponent === op.id)
      return [op.id, {
        games: sub.length,
        scoreRate: mean(sub.map(r => r.score)),
        wins: sub.filter(r => r.score === 1).length,
        losses: sub.filter(r => r.score === 0).length,
      }]
    })),
  }
}

function buildReflectUser(args: {
  deck: DeckSpec
  arm: ArmId
  round: Exclude<RoundId, 'r0'>
  currentPlan: GamePlanV1
  priorSummaries: Array<{ round: RoundId; summary: ReturnType<typeof summarizeRows> }>
  latestRows: readonly ScaleGameRow[]
}): string {
  const losses = args.latestRows
    .filter(r => r.score < 1)
    .slice(0, 6)
    .map(r => ({
      opponent: r.opponent,
      seed: r.seed,
      seat: r.seat,
      score: r.score,
      rounds: r.rounds,
      fallbackCount: r.fallbackCount,
      covenantEndNoLiben: r.covenantEndNoLiben,
      overrides: r.sampleOverrides,
    }))
  return [
    `# Reflection Round ${args.round} — Deck ${args.deck.id} (${args.deck.label}), Arm ${args.arm}`,
    '',
    '## Current GamePlanV1 (editable single tree; patch ops modify this plan directly)',
    JSON.stringify(args.currentPlan, null, 2),
    '',
    '## 32-Game Paired Evidence Trajectory (`r0`..latest)',
    JSON.stringify(args.priorSummaries, null, 2),
    '',
    '## Sample Losses / Draws from Latest Round',
    JSON.stringify(losses, null, 2),
    '',
    `Propose 1..8 targeted single-tree patch ops (without any \`"layer"\` key) to improve win rate cleanly on the 4 reference opponents.`,
    args.arm === 'treatment'
      ? 'You may co-evolve both the rule tree (`revise`/`add`/`remove`/`revise_opening`/`set_fallback`) AND `localSearch` (`revise_local_search`). Inspect whether high fallbackRate, weak rule priorities, poor opening choices, or suboptimal `localSearch` triggers/weights/margin caused losses.'
      : 'Use standard rule/opening/fallback patch ops only (`revise_local_search` is disallowed in `control`).',
    'Output strictly JSON `{"ops":[...]}`.',
  ].join('\n')
}

function stripJsonFences(raw: string): unknown {
  const trimmed = raw.trim()
  const unwrapped = trimmed.startsWith('```')
    ? trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
    : trimmed
  return JSON.parse(unwrapped)
}

async function saveStep(path: string, value: unknown, resume?: boolean) {
  if (resume) {
    await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  } else {
    await save(path, value)
  }
}

async function readExistingReplies(dir: string, maxAttempts: number) {
  const requests: string[] = []
  let lastAttempt = 0
  let lastIssues: string[] = []
  let anyAccepted = false
  for (let a = 1; a <= maxAttempts; a++) {
    const raw = await readFile(join(dir, `reply-${a}.json`), 'utf8').catch(() => null)
    if (!raw) break
    const parsed = JSON.parse(raw) as { reservationId?: string; accepted?: boolean; issues?: string[] }
    if (parsed.reservationId) requests.push(parsed.reservationId)
    lastAttempt = a
    anyAccepted = Boolean(parsed.accepted)
    lastIssues = Array.isArray(parsed.issues) ? parsed.issues : []
  }
  return { requests, lastAttempt, anyAccepted, lastIssues }
}

async function draftInitialPlan(args: {
  deck: DeckSpec
  arm: ArmId
  dir: string
  system: string
  user: string
  resume?: boolean
  binding: { baseUrl: string; apiKey: string; ledger: BudgetLedger }
}) {
  await mkdir(args.dir, { recursive: true })
  const deckCfg = DEFAULT_ASSETS_MANAGER.decode(args.deck.deckCode)
  const valCtx = { deck: deckCfg, data }

  if (args.resume) {
    const existingRaw = await readFile(join(args.dir, 'plan.json'), 'utf8').catch(() => null)
    if (existingRaw) {
      const plan = JSON.parse(existingRaw) as GamePlanV1
      const { requests, lastAttempt } = await readExistingReplies(args.dir, SCALE_POLICY.maxDraftAttempts)
      return { plan, status: 'patched' as const, attempts: Math.max(1, lastAttempt), requests }
    }
  }

  let suffix = ''
  const requests: string[] = []
  let startAttempt = 1
  if (args.resume) {
    const prior = await readExistingReplies(args.dir, SCALE_POLICY.maxDraftAttempts)
    if (prior.lastAttempt > 0) {
      requests.push(...prior.requests)
      startAttempt = prior.lastAttempt + 1
      if (prior.lastIssues.length > 0) {
        suffix = '\n\nPrevious draft failed validation. Fix ALL issues and return strictly valid GamePlanV1 JSON only: '
          + prior.lastIssues.slice(0, 12).join('; ').replace(/[^\x20-\x7e]/g, ' ').slice(0, SCALE_POLICY.maxRepairFeedbackBytes)
      }
    }
  }

  for (let attempt = startAttempt; attempt <= SCALE_POLICY.maxDraftAttempts; attempt++) {
    const user = args.user + suffix
    await saveStep(join(args.dir, `request-${attempt}.json`), {
      round: 'r0',
      attempt,
      arm: args.arm,
      deck: args.deck.id,
      userSha256: sha(user),
      systemSha256: sha(args.system),
    }, args.resume)

    let reservationId: string | null = null
    let transportStage: string | null = null
    const reply = await chatCompletion({
      binding: args.binding,
      system: args.system,
      user,
      model: SCALE_POLICY.model,
      temperature: SCALE_POLICY.temperature,
      seed: SCALE_POLICY.modelSeed + attempt - 1,
      maxTokens: SCALE_POLICY.maxOutputTokens,
      timeoutMs: SCALE_POLICY.timeoutMs,
      stream: true,
      visibleContentOnly: true,
      thinking: SCALE_POLICY.thinking,
      reasoningEffort: SCALE_POLICY.reasoningEffort,
      singleRequest: true,
      onRequest: id => {
        assert.ok(id)
        reservationId = id
        requests.push(id)
      },
    }).catch(async () => {
      const row = (await args.binding.ledger.readCallTranscripts()).find(r => r.reservationId === reservationId)
      transportStage = row?.failureStage ?? 'unknown'
      await saveStep(join(args.dir, `failure-${attempt}.json`), {
        reservationId,
        arm: args.arm,
        round: 'r0',
        attempt,
        outcome: row?.outcome ?? 'unverified',
        failureStage: row?.failureStage ?? null,
      }, args.resume)
      return null
    })

    let issues: string[] = []
    let candidate: GamePlanV1 | null = null
    if (!reply) {
      issues = [`transient transport error at stage=${transportStage}`]
    } else if (reply.refusal || reply.finishReason !== 'stop') {
      issues = ['expected complete non-refused GamePlanV1 JSON with finishReason=stop']
    } else {
      try {
        const parsed = stripJsonFences(reply.content)
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          issues = ['draft root must be a GamePlanV1 JSON object']
        } else {
          const norm = normalizePlanNumericFields(parsed as GamePlanV1)
          norm.version = 'GamePlanV1'
          norm.parentPlanId = null
          delete (norm as { derivedFromPlanId?: unknown }).derivedFromPlanId
          norm.createdAt = new Date().toISOString()
          norm.author = SCALE_POLICY.model
          norm.context = {
            deckCode: args.deck.deckCode,
            opponent: { kind: 'unknown_deck' },
            gameVersion: FROZEN_GAME_VERSION,
          }
          if (args.arm === 'control' && (norm as { localSearch?: unknown }).localSearch !== undefined) {
            issues = ['control arm must NOT include localSearch']
          } else {
            const repaired = autoRepairPlan(norm, valCtx)
            const val = validateGamePlan(repaired.plan, valCtx, { strictRaw: true })
            if (val.issues.length > 0) {
              issues = val.issues.map(i => `${i.path}: ${i.message}`)
            } else {
              repaired.plan.planId = computePlanId(repaired.plan)
              candidate = repaired.plan
            }
          }
        }
      } catch (e) {
        issues = [`JSON parse/prepare failed: ${e instanceof Error ? e.message : String(e)}`]
      }
    }

    await saveStep(join(args.dir, `reply-${attempt}.json`), {
      reservationId,
      finishReason: reply?.finishReason ?? 'transport-error',
      accepted: candidate !== null,
      content: reply?.content ?? '',
      ...(issues.length > 0 ? { issues } : { planId: candidate!.planId }),
    }, args.resume)

    if (candidate) {
      await saveStep(join(args.dir, 'plan.json'), candidate, args.resume)
      return { plan: candidate, status: 'patched' as const, attempts: attempt, requests }
    }

    suffix = '\n\nPrevious draft failed validation. Fix ALL issues and return strictly valid GamePlanV1 JSON only: '
      + issues.slice(0, 12).join('; ').replace(/[^\x20-\x7e]/g, ' ').slice(0, SCALE_POLICY.maxRepairFeedbackBytes)
  }

  throw new Error(`${args.deck.id}/${args.arm} r0 failed all ${SCALE_POLICY.maxDraftAttempts} drafting attempts`)
}

async function reflectRound(args: {
  deck: DeckSpec
  arm: ArmId
  round: Exclude<RoundId, 'r0'>
  dir: string
  currentPlan: GamePlanV1
  system: string
  user: string
  resume?: boolean
  binding: { baseUrl: string; apiKey: string; ledger: BudgetLedger }
}) {
  await mkdir(args.dir, { recursive: true })
  const deckCfg = DEFAULT_ASSETS_MANAGER.decode(args.deck.deckCode)
  const valCtx = { deck: deckCfg, data }

  if (args.resume) {
    const existingRaw = await readFile(join(args.dir, 'plan.json'), 'utf8').catch(() => null)
    if (existingRaw) {
      const plan = JSON.parse(existingRaw) as GamePlanV1
      const { requests, lastAttempt, anyAccepted } = await readExistingReplies(args.dir, SCALE_POLICY.maxReflectAttempts)
      return {
        plan,
        status: (anyAccepted ? 'patched' : 'rejected-retained') as 'patched' | 'rejected-retained',
        attempts: Math.max(1, lastAttempt),
        requests,
      }
    }
  }

  let suffix = ''
  const requests: string[] = []
  let startAttempt = 1
  if (args.resume) {
    const prior = await readExistingReplies(args.dir, SCALE_POLICY.maxReflectAttempts)
    if (prior.lastAttempt > 0) {
      requests.push(...prior.requests)
      startAttempt = prior.lastAttempt + 1
      if (prior.lastIssues.length > 0) {
        suffix = '\n\nPrevious patch rejected. Fix ALL issues and return strictly valid JSON {"ops":[...]}: '
          + prior.lastIssues.slice(0, 10).join('; ').replace(/[^\x20-\x7e]/g, ' ').slice(0, SCALE_POLICY.maxRepairFeedbackBytes)
      }
    }
  }

  for (let attempt = startAttempt; attempt <= SCALE_POLICY.maxReflectAttempts; attempt++) {
    const user = args.user + suffix
    await saveStep(join(args.dir, `request-${attempt}.json`), {
      round: args.round,
      attempt,
      arm: args.arm,
      deck: args.deck.id,
      userSha256: sha(user),
      systemSha256: sha(args.system),
    }, args.resume)

    let reservationId: string | null = null
    let transportStage: string | null = null
    const reply = await chatCompletion({
      binding: args.binding,
      system: args.system,
      user,
      model: SCALE_POLICY.model,
      temperature: SCALE_POLICY.temperature,
      seed: SCALE_POLICY.modelSeed + ROUNDS.indexOf(args.round) * 10 + attempt,
      maxTokens: SCALE_POLICY.maxOutputTokens,
      timeoutMs: SCALE_POLICY.timeoutMs,
      stream: true,
      visibleContentOnly: true,
      thinking: SCALE_POLICY.thinking,
      reasoningEffort: SCALE_POLICY.reasoningEffort,
      singleRequest: true,
      onRequest: id => {
        assert.ok(id)
        reservationId = id
        requests.push(id)
      },
    }).catch(async () => {
      const row = (await args.binding.ledger.readCallTranscripts()).find(r => r.reservationId === reservationId)
      transportStage = row?.failureStage ?? 'unknown'
      await saveStep(join(args.dir, `failure-${attempt}.json`), {
        reservationId,
        arm: args.arm,
        round: args.round,
        attempt,
        outcome: row?.outcome ?? 'unverified',
        failureStage: row?.failureStage ?? null,
      }, args.resume)
      return null
    })

    let issues: string[] = []
    let candidate: GamePlanV1 | null = null
    if (!reply) {
      issues = [`transient transport error at stage=${transportStage}`]
    } else if (reply.refusal || reply.finishReason !== 'stop') {
      issues = ['expected complete non-refused JSON patch {"ops":[...]} with finishReason=stop']
    } else {
      try {
        let parsed = stripJsonFences(reply.content)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const rec = parsed as Record<string, unknown>
          if (rec.action === 'patch' && 'ops' in rec) {
            const { action: _drop, ...rest } = rec
            parsed = rest
          }
        }
        const cmd = parsePlanPatchCommand(parsed, {
          maxOps: SCALE_POLICY.maxOpsPerPatch,
          allowLocalSearch: args.arm === 'treatment',
        })
        if (!cmd.ok) {
          issues = cmd.errors
        } else {
          const applied = applyPlanPatch(structuredClone(args.currentPlan), cmd.cmd, {
            allowLocalSearch: args.arm === 'treatment',
          })
          if (!applied.ok) {
            issues = applied.errors
          } else if (args.arm === 'control' && applied.plan.localSearch !== undefined) {
            issues = ['control arm may not define localSearch']
          } else {
            const val = validateGamePlan(applied.plan, valCtx, { strictRaw: true })
            if (val.issues.length > 0) {
              issues = val.issues.map(i => `${i.path}: ${i.message}`)
            } else {
              applyReflectLineage(applied.plan, { publishedPlan: args.currentPlan })
              applied.plan.planId = computePlanId(applied.plan)
              candidate = applied.plan
            }
          }
        }
      } catch (e) {
        issues = [`JSON parse failed: ${e instanceof Error ? e.message : String(e)}`]
      }
    }

    await saveStep(join(args.dir, `reply-${attempt}.json`), {
      reservationId,
      finishReason: reply?.finishReason ?? 'transport-error',
      accepted: candidate !== null,
      content: reply?.content ?? '',
      ...(issues.length > 0 ? { issues } : { planId: candidate!.planId }),
    }, args.resume)

    if (candidate) {
      await saveStep(join(args.dir, 'plan.json'), candidate, args.resume)
      return { plan: candidate, status: 'patched' as const, attempts: attempt, requests }
    }

    suffix = '\n\nPrevious patch rejected. Fix ALL issues and return strictly valid JSON {"ops":[...]}: '
      + issues.slice(0, 10).join('; ').replace(/[^\x20-\x7e]/g, ' ').slice(0, SCALE_POLICY.maxRepairFeedbackBytes)
  }

  const retained = structuredClone(args.currentPlan)
  await saveStep(join(args.dir, 'plan.json'), retained, args.resume)
  return { plan: retained, status: 'rejected-retained' as const, attempts: SCALE_POLICY.maxReflectAttempts, requests }
}

async function evalPlanAgainstAllOpponents(args: {
  deck: DeckSpec
  arm: ArmId
  armTag: string
  pool: 'evidence' | 'rating'
  seeds: readonly number[]
  plan: GamePlanV1
  outDir: string
  ledger: BudgetLedger
  refPlans: ReadonlyMap<DeckId, GamePlanV1>
}): Promise<ScaleGameRow[]> {
  const rows: ScaleGameRow[] = []
  for (const opp of DECK_ROSTER) {
    const oppPlan = args.refPlans.get(opp.id)!
    const batchDir = join(args.outDir, args.pool, args.armTag, opp.id)
    let summary: Awaited<ReturnType<typeof runPlanBatch>> | null = null
    const existingSummaryRaw = await readFile(join(batchDir, 'summary.json'), 'utf8').catch(() => null)
    if (existingSummaryRaw) {
      try {
        const parsed = JSON.parse(existingSummaryRaw) as Awaited<ReturnType<typeof runPlanBatch>>
        if (parsed.games === args.seeds.length * 2 && Array.isArray(parsed.perGame) && parsed.perGame.length === parsed.games) {
          summary = parsed
        }
      } catch {
        summary = null
      }
    }

    if (!summary) {
      await rm(batchDir, { recursive: true, force: true })
      const reservation = await args.ledger.reserveGames({
        count: args.seeds.length * 2,
        reason: `${args.deck.id}/${args.pool}/${args.armTag}/${opp.id}`,
      })
      assert.ok(reservation.ok, `games reservation refused for ${args.deck.id}/${args.pool}/${args.armTag}/${opp.id}`)

      summary = await runPlanBatch({
        plan: args.plan,
        opponent: { type: 'plan', plan: oppPlan as PlanBatchConfig['plan'] },
        opponentDeckCode: opp.deckCode,
        gameVersion: FROZEN_GAME_VERSION,
        traceSignatures: 'full',
        games: args.seeds.length * 2,
        seedBase: args.seeds[0]!,
        seeds: args.seeds,
        seatPairs: true,
        alternateFirstPlayer: true,
        concurrency: 2,
        outDir: batchDir,
      })
      assert.equal(summary.games, args.seeds.length * 2)
      await args.ledger.settleGames(reservation.reservationId, summary.games)
    }

    for (const row of summary.perGame) {
      assert.ok(row.winner === 0 || row.winner === 1 || row.winner === null)
      const trace: PlanTraceFile = JSON.parse(await readFile(join(batchDir, row.gameDir, 'plan_trace.json'), 'utf8'))
      assert.equal(trace.side, row.planSide)
      assert.ok(trace.entries.every(e => e.fallbackPolicy !== 'exception_default' && !e.notes?.some(n => /(?:^|:)exception:/i.test(n))))
      if (args.arm === 'control') assert.ok(trace.entries.every(e => e.localSearch === undefined))
      const score = row.winner === null ? 0.5 : Number(row.winner === row.planSide)
      rows.push(analyzeTrace(trace, args.arm, args.armTag, args.pool, opp.id, row.seed, row.planSide, score, row.rounds))
    }
  }
  return rows
}

function pairedComparison(rows: readonly ScaleGameRow[], seeds: readonly number[], aTag: RatingArmKey, bTag: RatingArmKey) {
  const map = new Map<string, number>()
  for (const r of rows) map.set(`${r.armTag}|${r.opponent}|${r.seed}|${r.seat}`, r.score)
  const clusterScores = (tag: RatingArmKey, oppIds: readonly DeckId[]) =>
    seeds.map(s => mean(oppIds.flatMap(o => [0, 1].map(seat => map.get(`${tag}|${o}|${s}|${seat}`)!))))
  const compareOpps = (oppIds: readonly DeckId[]) => {
    const xs = clusterScores(aTag, oppIds)
    const ys = clusterScores(bTag, oppIds)
    const deltas = ys.map((v, i) => v - xs[i]!)
    return {
      gamesPerArm: seeds.length * oppIds.length * 2,
      seedClusters: seeds.length,
      baselineScore: mean(xs),
      candidateScore: mean(ys),
      delta: mean(deltas),
      paired95: bootstrap95(deltas),
    }
  }
  return {
    pair: `${bTag} - ${aTag}`,
    overall: compareOpps(DECK_ROSTER.map(d => d.id)),
    byOpponent: Object.fromEntries(DECK_ROSTER.map(d => [d.id, compareOpps([d.id])])),
  }
}

async function runDeckWorker(args: {
  deck: DeckSpec
  rootDir: string
  mockUrl?: string
  resume?: boolean
}) {
  const isMock = args.mockUrl !== undefined
  const restoreNetwork = args.mockUrl ? guardLoopback(args.mockUrl) : null
  const deckDir = join(args.rootDir, 'decks', args.deck.id)
  await mkdir(deckDir, { recursive: true })

  if (args.resume) {
    const doneReport = await stat(join(deckDir, 'report.json')).then(() => true, () => false)
    if (doneReport) {
      if (restoreNetwork) restoreNetwork()
      console.log(`[worker:${args.deck.id}] report.json already exists; skipping`)
      return
    }
  }

  const evSeeds = isMock ? MOCK_EVIDENCE_SEEDS : EVIDENCE_SEEDS
  const rtSeeds = isMock ? MOCK_RATING_SEEDS : RATING_SEEDS
  const maxGames = evSeeds.length * DECK_ROSTER.length * 2 * (ROUNDS.length * ARMS.length)
    + rtSeeds.length * DECK_ROSTER.length * 2 * 4

  const ledgerDir = join(deckDir, 'budget')
  const ledgerExists = await stat(join(ledgerDir, 'ledger.json')).then(() => true, () => false)
  const ledger = args.resume && ledgerExists
    ? await (async () => {
      const existing = await BudgetLedger.open(ledgerDir)
      await existing.reapStaleReservations(0)
      return existing
    })()
    : await BudgetLedger.init({
      dir: ledgerDir,
      maxGames,
      maxCalls: SCALE_POLICY.maxCallsPerDeck,
      maxTokens: SCALE_POLICY.maxCallsPerDeck * (200_000 + SCALE_POLICY.maxOutputTokens),
      allowedModels: [SCALE_POLICY.model],
      ...(isMock ? {} : {
        pricing: { [SCALE_POLICY.model]: SCALE_POLICY.pricing },
        allowedEndpointHosts: [new URL(SCALE_POLICY.endpoint).hostname],
      }),
    })

  try {
    const binding = isMock
      ? { baseUrl: args.mockUrl!, apiKey: 'local-test-only', ledger }
      : { baseUrl: SCALE_POLICY.endpoint, apiKey: process.env.OPENAI_API_KEY ?? '', ledger }
    assert.ok(binding.apiKey, 'missing OPENAI_API_KEY')

    const refPlans = new Map<DeckId, GamePlanV1>()
    for (const op of DECK_ROSTER) {
      const p = JSON.parse(await readFile(resolve(PKG, op.refPlanPath), 'utf8')) as GamePlanV1
      assert.equal(p.planId, op.expectedRefPlanId)
      refPlans.set(op.id, p)
    }

    const plans: Record<ArmId, Partial<Record<RoundId, GamePlanV1>>> = { control: {}, treatment: {} }
    const roundLogs: Array<{
      arm: ArmId
      round: RoundId
      status: 'patched' | 'rejected-retained'
      attempts: number
      planId: string
      requests: string[]
      localSearch: LocalSearchV1 | null
      ruleCount: number
      phaseCount: number
      evidenceSummary: ReturnType<typeof summarizeRows>
    }> = []
    const allEvidenceRows: ScaleGameRow[] = []

    for (const arm of ARMS) {
      const authorSys = buildAuthorSystem(arm)
      const authorUser = await buildAuthorUser(args.deck, arm)
      const reflectSys = buildReflectSystem(arm)
      const armEvRows: ScaleGameRow[] = []
      const priorSummaries: Array<{ round: RoundId; summary: ReturnType<typeof summarizeRows> }> = []

      const drafted = await draftInitialPlan({
        deck: args.deck,
        arm,
        dir: join(deckDir, arm, 'r0'),
        system: authorSys,
        user: authorUser,
        resume: args.resume === true,
        binding,
      })
      plans[arm].r0 = drafted.plan
      const r0Rows = await evalPlanAgainstAllOpponents({
        deck: args.deck,
        arm,
        armTag: `${arm}_r0`,
        pool: 'evidence',
        seeds: evSeeds,
        plan: drafted.plan,
        outDir: deckDir,
        ledger,
        refPlans,
      })
      armEvRows.push(...r0Rows)
      allEvidenceRows.push(...r0Rows)
      const r0Summary = summarizeRows(r0Rows)
      priorSummaries.push({ round: 'r0', summary: r0Summary })
      roundLogs.push({
        arm,
        round: 'r0',
        status: drafted.status,
        attempts: drafted.attempts,
        planId: drafted.plan.planId,
        requests: drafted.requests,
        localSearch: drafted.plan.localSearch ?? null,
        ruleCount: drafted.plan.rules.length,
        phaseCount: drafted.plan.phases.length,
        evidenceSummary: r0Summary,
      })

      let currentPlan = drafted.plan
      for (const round of ['r1', 'r2', 'r3', 'r4'] as const) {
        const prevRound: RoundId = round === 'r1' ? 'r0' : round === 'r2' ? 'r1' : round === 'r3' ? 'r2' : 'r3'
        const reflectUser = buildReflectUser({
          deck: args.deck,
          arm,
          round,
          currentPlan,
          priorSummaries,
          latestRows: armEvRows.filter(r => r.armTag === `${arm}_${prevRound}`),
        })
        const revised = await reflectRound({
          deck: args.deck,
          arm,
          round,
          dir: join(deckDir, arm, round),
          currentPlan,
          system: reflectSys,
          user: reflectUser,
          resume: args.resume === true,
          binding,
        })
        currentPlan = revised.plan
        plans[arm][round] = currentPlan
        const roundRows = await evalPlanAgainstAllOpponents({
          deck: args.deck,
          arm,
          armTag: `${arm}_${round}`,
          pool: 'evidence',
          seeds: evSeeds,
          plan: currentPlan,
          outDir: deckDir,
          ledger,
          refPlans,
        })
        armEvRows.push(...roundRows)
        allEvidenceRows.push(...roundRows)
        const roundSummary = summarizeRows(roundRows)
        priorSummaries.push({ round, summary: roundSummary })
        roundLogs.push({
          arm,
          round,
          status: revised.status,
          attempts: revised.attempts,
          planId: currentPlan.planId,
          requests: revised.requests,
          localSearch: currentPlan.localSearch ?? null,
          ruleCount: currentPlan.rules.length,
          phaseCount: currentPlan.phases.length,
          evidenceSummary: roundSummary,
        })
      }
    }

    // Evaluate r0 and r4 of both arms on the unseen 128-game rating pool
    const ratingRows: ScaleGameRow[] = []
    const ratingTargets: Array<{ key: RatingArmKey; arm: ArmId; round: 'r0' | 'r4' }> = [
      { key: 'control_r0', arm: 'control', round: 'r0' },
      { key: 'control_r4', arm: 'control', round: 'r4' },
      { key: 'treatment_r0', arm: 'treatment', round: 'r0' },
      { key: 'treatment_r4', arm: 'treatment', round: 'r4' },
    ]
    for (const t of ratingTargets) {
      ratingRows.push(...await evalPlanAgainstAllOpponents({
        deck: args.deck,
        arm: t.arm,
        armTag: t.key,
        pool: 'rating',
        seeds: rtSeeds,
        plan: plans[t.arm][t.round]!,
        outDir: deckDir,
        ledger,
        refPlans,
      }))
    }

    const snapshot = await ledger.snapshot()
    const transcripts = await ledger.readCallTranscripts()
    assert.equal(snapshot.openCalls, 0)
    assert.equal(snapshot.openGames, 0)
    assert.equal(transcripts.length, snapshot.totals.callsReserved)
    assert.equal(snapshot.totals.gamesSettled, maxGames)

    const deckReport = {
      schema: `${SCHEMA}#deck`,
      deck: args.deck,
      budget: {
        committedCny: snapshot.committed.cny,
        committedCalls: snapshot.committed.calls,
        committedTokens: snapshot.committed.tokens,
        committedGames: snapshot.committed.games,
        openCalls: snapshot.openCalls,
        openGames: snapshot.openGames,
        transcripts,
      },
      rounds: roundLogs,
      rating: {
        byArm: Object.fromEntries(ratingTargets.map(t => [t.key, summarizeRows(ratingRows.filter(r => r.armTag === t.key))])),
        paired: {
          treatment_r0_vs_control_r0: pairedComparison(ratingRows, rtSeeds, 'control_r0', 'treatment_r0'),
          treatment_r4_vs_control_r4: pairedComparison(ratingRows, rtSeeds, 'control_r4', 'treatment_r4'),
          control_r4_vs_control_r0: pairedComparison(ratingRows, rtSeeds, 'control_r0', 'control_r4'),
          treatment_r4_vs_treatment_r0: pairedComparison(ratingRows, rtSeeds, 'treatment_r0', 'treatment_r4'),
        },
      },
      ratingRows,
    }
    await save(join(deckDir, 'report.json'), deckReport)
    console.log(`[worker:${args.deck.id}] done games=${snapshot.committed.games} calls=${snapshot.committed.calls} cny=${snapshot.committed.cny.toFixed(6)}`)
  } finally {
    if (restoreNetwork) restoreNetwork()
  }
}

async function startScaleMockServer() {
  const skillByDeck = new Map<DeckId, { charId: number; skillId: number }>()
  for (const d of DECK_ROSTER) {
    const dec = DEFAULT_ASSETS_MANAGER.decode(d.deckCode)
    const charId = dec.characters[0]!
    const ch = data.characters.get(charId)
    assert.ok(ch, `missing character ${charId}`)
    const sk = ch.skills.find(s => s.initiativeSkillConfig)
    assert.ok(sk, `missing initiative skill for ${charId}`)
    skillByDeck.set(d.id, { charId, skillId: sk.id })
  }

  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'POST')
      assert.equal(req.url, '/chat/completions')
      let raw = ''
      for await (const chunk of req) raw += chunk
      const body = JSON.parse(raw)
      assert.equal(body.model, SCALE_POLICY.model)
      assert.equal(body.max_tokens, SCALE_POLICY.maxOutputTokens)
      assert.equal(body.enable_thinking, SCALE_POLICY.thinking)
      assert.equal(body.reasoning_effort, SCALE_POLICY.reasoningEffort)
      const sys = String(body.messages?.[0]?.content ?? '')
      const user = String(body.messages?.[1]?.content ?? '')

      const deckSpec = DECK_ROSTER.find(d => user.includes(d.deckCode) || user.includes(`Deck ${d.id}`))
      assert.ok(deckSpec, 'cannot detect deck in mock request')
      const { charId, skillId } = skillByDeck.get(deckSpec.id)!
      const isTreatment = sys.includes('Declarative Zero-Omniscience `localSearch`') || user.includes('Arm treatment')
      const isReflect = user.includes('Reflection Round ')

      let content = ''
      if (!isReflect) {
        const plan: Record<string, unknown> = {
          version: 'GamePlanV1',
          planId: 'draft-mock',
          parentPlanId: null,
          createdAt: '2026-12-10T00:00:00Z',
          author: SCALE_POLICY.model,
          context: { deckCode: deckSpec.deckCode, opponent: { kind: 'unknown_deck' }, gameVersion: FROZEN_GAME_VERSION },
          predictions: { winRateEstimate: 0.5, expectedRounds: 6, confidence: 0.5, keyThreats: ['burst'] },
          opening: {
            chooseActive: [{ characterDefId: charId, reason: 'open active' }],
            mulligan: [],
            reroll: [],
          },
          phases: [],
          rules: [
            { priority: 10, when: [], then: { action_case: 'useSkill', skill_def_id: skillId }, reason: 'use skill' },
            { priority: 90, when: [], then: { action_case: 'declareEnd' }, reason: 'end round' },
          ],
          fallback: { policy: 'declare_end' },
        }
        if (isTreatment) {
          plan.localSearch = {
            enabled: true,
            triggers: ['on_dice_producer', 'on_fallback'],
            maxDepth: 2,
            beamWidth: 3,
            maxNodes: 16,
            maxSearchesPerGame: 6,
            fastChainLimit: 2,
            includeOpponentReply: false,
            overrideMargin: 4,
            pruning: { skipWastedDiceProducers: true, pruneUselessTuning: true, noImmediateSwitchBack: true },
            leafWeights: { hpDiff: 5, killDiff: 25, energyDiff: 3, handDiff: 1, wastedDicePenalty: 3, diceGainUtilizationBonus: 4 },
          }
        }
        content = JSON.stringify(plan)
      } else {
        const roundMatch = /Reflection Round (r[1-4])/.exec(user)
        const rNum = Number(roundMatch?.[1]?.slice(1) ?? 1)
        const ops: unknown[] = [
          {
            op: 'revise',
            ruleRef: 'global:10',
            when: [{ field: 'dice.total', op: '>=', value: 1 }],
            then: { action_case: 'useSkill', skill_def_id: skillId },
            reason: `mock refine r${rNum}`,
          },
        ]
        if (isTreatment) {
          ops.push({
            op: 'revise_local_search',
            localSearch: {
              enabled: true,
              triggers: ['on_dice_producer', 'on_fallback'],
              maxDepth: 2,
              beamWidth: 3,
              maxNodes: 16,
              maxSearchesPerGame: 6,
              fastChainLimit: 2,
              includeOpponentReply: false,
              overrideMargin: 4 + rNum,
              pruning: { skipWastedDiceProducers: true, pruneUselessTuning: true, noImmediateSwitchBack: true },
              leafWeights: { hpDiff: 6 + rNum, killDiff: 25, energyDiff: 3, handDiff: 1, wastedDicePenalty: 3, diceGainUtilizationBonus: 4 },
            },
            reason: `mock localSearch tuning r${rNum}`,
          })
        }
        content = JSON.stringify({ ops })
      }

      const packet = {
        model: SCALE_POLICY.model,
        choices: [{ delta: { content, reasoning_content: `mock-cot-${deckSpec.id}` }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 500, completion_tokens: 220, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 500 },
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(`data: ${JSON.stringify(packet)}\n\ndata: [DONE]\n\n`)
    } catch (e) {
      res.writeHead(400)
      res.end(`mock error: ${e instanceof Error ? e.message : String(e)}`)
    }
  })

  await new Promise<void>((ok, fail) => {
    server.once('error', fail)
    server.listen(0, '127.0.0.1', ok)
  })
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    baseUrl,
    async close() {
      server.closeAllConnections()
      await new Promise<void>((ok, fail) => server.close(e => (e ? fail(e) : ok())))
    },
  }
}

async function spawnWorkerProcess(args: string[]) {
  return new Promise<void>((ok, fail) => {
    const child = spawn('pnpm', ['exec', 'gnx', 'scripts/ops/local-search-scale.ts', ...args], {
      cwd: PKG,
      shell: true,
      stdio: 'inherit',
      env: process.env,
    })
    child.once('error', fail)
    child.once('exit', code => {
      if (code === 0) ok()
      else fail(new Error(`worker exited with code ${code}: ${args.join(' ')}`))
    })
  })
}

async function aggregateAllDecks(root: string, mode: 'mock' | 'execute', rtSeeds: readonly number[]) {
  type DeckReport = {
    deck: DeckSpec
    budget: {
      committedCny: number
      committedCalls: number
      committedTokens: number
      committedGames: number
      openCalls: number
      openGames: number
      transcripts: BudgetCallTranscript[]
    }
    rounds: Array<{
      arm: ArmId
      round: RoundId
      status: string
      attempts: number
      planId: string
      localSearch: LocalSearchV1 | null
      ruleCount: number
      evidenceSummary: ReturnType<typeof summarizeRows>
    }>
    rating: {
      byArm: Record<RatingArmKey, ReturnType<typeof summarizeRows>>
      paired: {
        treatment_r0_vs_control_r0: ReturnType<typeof pairedComparison>
        treatment_r4_vs_control_r4: ReturnType<typeof pairedComparison>
        control_r4_vs_control_r0: ReturnType<typeof pairedComparison>
        treatment_r4_vs_treatment_r0: ReturnType<typeof pairedComparison>
      }
    }
    ratingRows: ScaleGameRow[]
  }

  const deckReports: Record<string, DeckReport> = {}
  const allRatingRows: Array<ScaleGameRow & { ownDeck: DeckId }> = []
  let totalCny = 0
  let totalCalls = 0
  let totalTokens = 0
  let totalGames = 0
  let totalOpenCalls = 0
  let totalOpenGames = 0

  for (const deck of DECK_ROSTER) {
    const dr = JSON.parse(await readFile(join(root, 'decks', deck.id, 'report.json'), 'utf8')) as DeckReport
    deckReports[deck.id] = dr
    totalCny += dr.budget.committedCny
    totalCalls += dr.budget.committedCalls
    totalTokens += dr.budget.committedTokens
    totalGames += dr.budget.committedGames
    totalOpenCalls += dr.budget.openCalls
    totalOpenGames += dr.budget.openGames
    for (const r of dr.ratingRows) allRatingRows.push({ ...r, ownDeck: deck.id })
  }

  const pooledCompare = (subsetDecks: readonly DeckId[], aTag: RatingArmKey, bTag: RatingArmKey) => {
    const subRows = allRatingRows.filter(r => subsetDecks.includes(r.ownDeck))
    const map = new Map<string, number>()
    for (const r of subRows) map.set(`${r.ownDeck}|${r.armTag}|${r.opponent}|${r.seed}|${r.seat}`, r.score)
    const clusterMean = (tag: RatingArmKey) =>
      rtSeeds.map(s => mean(subsetDecks.flatMap(od => DECK_ROSTER.flatMap(opp => [0, 1].map(seat => map.get(`${od}|${tag}|${opp.id}|${s}|${seat}`)!)))))
    const xs = clusterMean(aTag)
    const ys = clusterMean(bTag)
    const deltas = ys.map((v, i) => v - xs[i]!)
    return {
      decks: subsetDecks,
      gamesPerArm: subsetDecks.length * rtSeeds.length * DECK_ROSTER.length * 2,
      seedClusters: rtSeeds.length,
      baselineScore: mean(xs),
      candidateScore: mean(ys),
      delta: mean(deltas),
      paired95: bootstrap95(deltas),
    }
  }

  const allDeckIds = DECK_ROSTER.map(d => d.id)
  const covenantDecks = DECK_ROSTER.filter(d => d.has330002).map(d => d.id)
  const nonCovenantDecks = DECK_ROSTER.filter(d => !d.has330002).map(d => d.id)

  const pooledByArm = Object.fromEntries((['control_r0', 'control_r4', 'treatment_r0', 'treatment_r4'] as const).map(tag => [
    tag,
    summarizeRows(allRatingRows.filter(r => r.armTag === tag)),
  ]))

  const aggregated = {
    schema: SCHEMA,
    mode,
    decks: DECK_ROSTER,
    rounds: ROUNDS,
    seeds: { evidence: EVIDENCE_SEEDS, rating: rtSeeds },
    budget: {
      committedCny: totalCny,
      committedCalls: totalCalls,
      committedTokens: totalTokens,
      committedGames: totalGames,
      openCalls: totalOpenCalls,
      openGames: totalOpenGames,
    },
    pooled: {
      byArm: pooledByArm,
      allDecks: {
        treatment_r0_vs_control_r0: pooledCompare(allDeckIds, 'control_r0', 'treatment_r0'),
        treatment_r4_vs_control_r4: pooledCompare(allDeckIds, 'control_r4', 'treatment_r4'),
        control_r4_vs_control_r0: pooledCompare(allDeckIds, 'control_r0', 'control_r4'),
        treatment_r4_vs_treatment_r0: pooledCompare(allDeckIds, 'treatment_r0', 'treatment_r4'),
      },
      with330002Decks: {
        treatment_r4_vs_control_r4: pooledCompare(covenantDecks, 'control_r4', 'treatment_r4'),
      },
      without330002Decks: {
        treatment_r4_vs_control_r4: pooledCompare(nonCovenantDecks, 'control_r4', 'treatment_r4'),
      },
    },
    byDeck: Object.fromEntries(DECK_ROSTER.map(d => [d.id, {
      deck: d,
      budget: deckReports[d.id]!.budget,
      rounds: deckReports[d.id]!.rounds,
      rating: deckReports[d.id]!.rating,
    }])),
  }

  await save(join(root, 'report.json'), aggregated)
  const md = [
    `# Scaled From-Scratch Co-Evolution Report (${mode})`,
    '',
    `- Decks: ${DECK_ROSTER.map(d => d.id).join(', ')}`,
    `- Rounds: ${ROUNDS.join(' -> ')} (G0 from-scratch + r1..r4 reflection)`,
    `- Committed Cost: ¥${totalCny.toFixed(6)} (${totalCalls} calls, ${totalTokens} tokens, ${totalGames} games, open=${totalOpenCalls}/${totalOpenGames})`,
    '',
    '## Pooled Rating Comparison (All 4 Decks)',
    `- treatment_r0 vs control_r0: ${(aggregated.pooled.allDecks.treatment_r0_vs_control_r0.delta * 100).toFixed(2)} pp`,
    `- treatment_r4 vs control_r4: ${(aggregated.pooled.allDecks.treatment_r4_vs_control_r4.delta * 100).toFixed(2)} pp`,
    `- with-330002 decks (leilang, pub-a) treatment_r4 vs control_r4: ${(aggregated.pooled.with330002Decks.treatment_r4_vs_control_r4.delta * 100).toFixed(2)} pp`,
    `- without-330002 decks (train, pub-b) treatment_r4 vs control_r4: ${(aggregated.pooled.without330002Decks.treatment_r4_vs_control_r4.delta * 100).toFixed(2)} pp`,
    '',
    `Report JSON: ${relative(PKG, join(root, 'report.json'))}`,
  ].join('\n')
  await save(join(root, 'summary.md'), md)
  console.log(json(aggregated))
}

async function main() {
  const args = process.argv.slice(2)
  if (args.includes('--worker')) {
    const deckIdx = args.indexOf('--deck')
    const outIdx = args.indexOf('--out')
    const mockIdx = args.indexOf('--mock-url')
    const resume = args.includes('--resume')
    const deckId = deckIdx >= 0 ? args[deckIdx + 1] : ''
    const outRoot = outIdx >= 0 ? args[outIdx + 1] : ''
    const mockUrl = mockIdx >= 0 ? args[mockIdx + 1] : undefined
    const deck = DECK_ROSTER.find(d => d.id === deckId)
    assert.ok(deck && outRoot, 'worker requires valid --deck and --out')
    await runDeckWorker({ deck, rootDir: outRoot, resume, ...(mockUrl !== undefined ? { mockUrl } : {}) })
    return
  }

  const mode = args.includes('--execute') ? 'execute' : args.includes('--mock') ? 'mock' : 'dry-run'
  const resume = args.includes('--resume')
  await verifyScaleInputs()

  if (mode === 'dry-run') {
    const sampleUser = await buildAuthorUser(DECK_ROSTER[0]!, 'treatment')
    console.log(json({
      schema: SCHEMA,
      mode,
      decks: DECK_ROSTER,
      arms: ARMS,
      rounds: ROUNDS,
      evidenceSeeds: EVIDENCE_SEEDS,
      ratingSeeds: RATING_SEEDS,
      plannedGames: DECK_ROSTER.length * (EVIDENCE_SEEDS.length * DECK_ROSTER.length * 2 * 10 + RATING_SEEDS.length * DECK_ROSTER.length * 2 * 4),
      maxPlannedCalls: DECK_ROSTER.length * ARMS.length * (SCALE_POLICY.maxDraftAttempts + 4 * SCALE_POLICY.maxReflectAttempts),
      typicalCalls: DECK_ROSTER.length * ARMS.length * ROUNDS.length,
      model: SCALE_POLICY.model,
      maxOutputTokens: SCALE_POLICY.maxOutputTokens,
      thinking: SCALE_POLICY.thinking,
      reasoningEffort: SCALE_POLICY.reasoningEffort,
      cnyHardCap: null,
      authorPromptChars: {
        controlSystem: buildAuthorSystem('control').length,
        treatmentSystem: buildAuthorSystem('treatment').length,
        sampleUser: sampleUser.length,
      },
      reflectPromptChars: {
        controlSystem: buildReflectSystem('control').length,
        treatmentSystem: buildReflectSystem('treatment').length,
      },
    }))
    return
  }

  const isMock = mode === 'mock'
  const root = isMock ? await mkdtemp(join(PKG, 'output/local-search-scale-mock-')) : join(PKG, OUT_REL)
  if (!isMock) {
    const exists = await stat(root).then(() => true, () => false)
    if (!resume) assert.ok(!exists, `${root} already exists; refusing to overwrite`)
    await mkdir(root, { recursive: true })
  }

  const mockServer = isMock ? await startScaleMockServer() : null
  try {
    const settled = await Promise.allSettled(DECK_ROSTER.map(deck =>
      spawnWorkerProcess([
        '--worker',
        '--deck',
        deck.id,
        '--out',
        root,
        ...(resume ? ['--resume'] : []),
        ...(mockServer ? ['--mock-url', mockServer.baseUrl] : ['--execute']),
      ])))
    const failed = settled
      .map((res, idx) => (res.status === 'rejected' ? `${DECK_ROSTER[idx]!.id}: ${String(res.reason)}` : null))
      .filter((x): x is string => x !== null)
    if (failed.length > 0) {
      throw new Error(`one or more deck workers failed: ${failed.join(' | ')}`)
    }
    await aggregateAllDecks(root, isMock ? 'mock' : 'execute', isMock ? MOCK_RATING_SEEDS : RATING_SEEDS)
  } finally {
    if (mockServer) await mockServer.close()
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main()
}
