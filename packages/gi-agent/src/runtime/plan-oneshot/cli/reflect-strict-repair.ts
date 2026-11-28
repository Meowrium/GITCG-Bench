// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

import { writeFileSync } from 'node:fs'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, win32 } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { DEFAULT_ASSETS_MANAGER } from '@gi-tcg/assets-manager'
import getData from '@gi-tcg/data'
import type { GamePlanV1 } from '../game-plan-v1.js'
import { validateStrictPlan, type PlanPortfolioV1 } from '../portfolio.js'
import { applyReflectLineage } from '../plan-lineage.js'
import { computePlanId } from '../validate.js'
import { chatCompletion, type LlmCallOptions, type LlmCallResult } from './llm.js'

export interface StrictRepairOptions {
  candidateManifest: string
  parentManifest: string
  /** Must not exist. Even a failed request consumes this attempt directory. */
  outDir: string
  round: number
  /** Each line starts with general.<plan path> or single:<label>.<plan path>. */
  issues: string[]
  model: string
  timeoutMs?: number
  maxTokens?: number
  temperature?: number
  seed?: number
  thinking?: boolean
  reasoningEffort?: string
  stream?: boolean
}

type Scalar = boolean | number | string
type JsonMap = Record<string, unknown>
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}
function object(x: unknown): x is JsonMap {
  return x !== null && typeof x === 'object' && !Array.isArray(x)
}
function integer(x: unknown): x is number {
  return typeof x === 'number' && Number.isSafeInteger(x) && x >= 0
}
function json(x: unknown) { return JSON.stringify(x, null, 2) + '\n' }
const exclusive = { encoding: 'utf8', flag: 'wx' } as const

async function readLayers(path: string) {
  const root = await realpath(dirname(path))
  const manifest: PlanPortfolioV1 = JSON.parse(await readFile(path, 'utf8'))
  check(manifest.version === 'PlanPortfolioV1' && Array.isArray(manifest.singles), 'invalid portfolio manifest')
  const specs = [{ key: 'general', ref: manifest.generalPlan, deck: null as string | null }, ...manifest.singles.map(s => {
    const label = s.label ?? s.opponentDeckCode
    check(typeof label === 'string' && label.length > 0 && !/[:\r\n]/.test(label) && typeof s.opponentDeckCode === 'string', 'invalid single binding')
    return { key: `single:${label}`, ref: s.planRef, deck: s.opponentDeckCode }
  })]
  check(new Set(specs.map(s => s.key)).size === specs.length, 'duplicate layer')
  const layers = await Promise.all(specs.map(async spec => {
    // Only JSON files inside this manifest's own tree (including after symlink resolution).
    check(typeof spec.ref === 'string' && spec.ref.endsWith('.json') && !win32.parse(spec.ref).root && !spec.ref.split(/[\\/]/).includes('..'), 'unsafe plan reference')
    const file = await realpath(resolve(root, spec.ref))
    const rel = relative(root, file)
    check(rel && !isAbsolute(rel) && rel.split(/[\\/]/)[0] !== '..', 'plan reference leaves portfolio')
    const plan: GamePlanV1 = JSON.parse(await readFile(file, 'utf8'))
    check(plan.version === 'GamePlanV1' && plan.context?.gameVersion === 'v4.0.0', 'strict repair requires V4.0.0 GamePlanV1')
    check(plan.planId === computePlanId(plan), 'stale content ID; repair cannot rewrite provenance')
    const opp = plan.context.opponent
    check(spec.deck === null ? opp.kind === 'unknown_deck' : opp.kind === 'known_deck' && opp.deckCode === spec.deck, 'layer binding mismatch')
    return { ...spec, plan }
  }))
  return { manifest, layers }
}

// Only replacements of reported, already existing policy leaves. Never edit structure,
// priority, rule identity, layer routing, context, provenance, reasons or predictions.
const whenLeaf = /^(?:(?:phases\[\d+\]\.)?rules\[\d+\]|phases\[\d+\]|opening\.(?:chooseActive|reroll|mulligan)\[\d+\])\.when\[\d+\](?:\.anyOf\[\d+\])?\.(?:field|op|value)$/
const actionLeaf = /^(?:phases\[\d+\]\.)?rules\[\d+\]\.then\.(?:action_case|target|card_def_id|skill_def_id|skill_type|card_tag|require_tag|damage_min|kills|allow_effectless|discard\.(?:duplicates_only|(?:prefer|allow_def_ids|forbid_def_ids|allow_tags|forbid_tags)\[\d+\]))$/
const openingLeaf = /^opening\.(?:chooseActive\[\d+\]\.characterDefId|mulligan\[\d+\]\.(?:keep|toss)\.cardDefId)$/
function slot(tree: unknown, path: string) {
  const parts = path.match(/[A-Za-z_]+|\d+/g)!
  let cursor: unknown = tree
  for (const k of parts.slice(0, -1)) {
    if (!cursor || typeof cursor !== 'object' || !Object.hasOwn(cursor, k)) return undefined
    cursor = (cursor as JsonMap)[k]
  }
  const key = parts.at(-1)!
  if (!cursor || typeof cursor !== 'object' || !Object.hasOwn(cursor, key)) return undefined
  return { owner: cursor as JsonMap, key }
}

const OPS = ['==', '!=', '<', '<=', '>', '>=']
const ACTIONS = ['useSkill', 'playCard', 'switchActive', 'declareEnd', 'elementalTuning']
const SKILLS = ['normal_attack', 'elemental_skill', 'burst']
const TAGS = ['item', 'food', 'talent', 'artifact', 'weapon', 'place', 'ally']
const TARGETS = ['opponent.active', 'opponent.benched']
const FIELDS = ['round', 'turn', 'self.active.satied', 'opponent.active.satied', 'self.active.hp', 'opponent.active.hp', 'dice.total', 'hand.count', 'self.active.energy', 'opponent.active.energy']
// No arbitrary lexical token (including names hidden inside flag/tag/var slots) goes on the wire.
const publicStrings = new Set([...OPS, ...ACTIONS, ...SKILLS, ...TAGS, ...TARGETS, ...FIELDS, '*', 'self.active.satiated', 'opponent.active.satiated', 'true', 'false'])
function project(x: unknown): Scalar | null {
  return typeof x === 'boolean' || (typeof x === 'number' && Number.isFinite(x)) || (typeof x === 'string' && publicStrings.has(x)) ? x : null
}

// The model selects an index, not a patch program. Candidate string contents and validator
// prose can contain paths or raw evidence; even the parent hint uses the same projection.
function choices(path: string, current: unknown, parent: unknown, plan: GamePlanV1): Scalar[] {
  const p = project(parent)
  const out: Scalar[] = p === null ? [] : [p]
  if (path.endsWith('.field')) {
    if (current === 'self.active.satiated') out.push('self.active.satied')
    if (current === 'opponent.active.satiated') out.push('opponent.active.satied')
  } else if (path.endsWith('.op')) out.push(...OPS)
  else if (path.endsWith('.action_case')) out.push(...ACTIONS)
  else if (path.endsWith('.skill_type')) out.push(...SKILLS)
  else if (/\.(?:kills|allow_effectless|duplicates_only|value)$/.test(path)) out.push(true, false)
  else if (/\.(?:card_tag|require_tag|(?:allow|forbid)_tags\[\d+\])$/.test(path)) out.push(...TAGS)
  else if (/\.(?:target|card_def_id|skill_def_id|(?:allow_def_ids|forbid_def_ids|prefer)\[\d+\])$/.test(path)) {
    // These options come exclusively from our own public deck/character definitions.
    const deck = DEFAULT_ASSETS_MANAGER.decode(plan.context.deckCode)
    if (path.endsWith('.skill_def_id')) {
      const data = getData('v4.0.0')
      for (const id of deck.characters) {
        for (const s of data.characters.get(id)?.skills ?? []) {
          if ('initiativeSkillConfig' in s && s.initiativeSkillConfig && integer(s.id)) out.push(s.id)
        }
      }
    } else if (path.endsWith('.target')) out.push(...deck.characters, ...TARGETS)
    else out.push(...deck.cards)
  }
  if (typeof current === 'string' && /^-?\d{1,9}(?:\.\d{1,6})?$/.test(current)) out.push(Number(current))
  return [...new Set(out)].filter(v => v !== current)
}

type Layer = Awaited<ReturnType<typeof readLayers>>['layers'][number]
function targetsFor(issues: string[], layers: Layer[], parents: Map<string, Layer>) {
  check(Array.isArray(issues) && issues.length > 0 && issues.length <= 64, 'missing or excessive repair issues')
  const seen = new Set<string>()
  return issues.flatMap(issue => {
    check(typeof issue === 'string' && !/[\r\n]/.test(issue), 'expected a single scoped issue')
    for (const [layerIndex, layer] of layers.entries()) {
      const prefix = [layer.key, ...(layerIndex ? [`singles[${layerIndex - 1}]`] : [])].find(p => issue.startsWith(p))
      if (!prefix) continue
      // Ignore, never forward, the entire human-readable diagnostic suffix.
      const match = /^(?:\.|:\s*|\s+)([a-zA-Z_0-9.[\]]+)(?:\s*:\s*.*)?$/.exec(issue.slice(prefix.length))
      if (!match) continue
      const path = match[1]!
      if (!whenLeaf.test(path) && !actionLeaf.test(path) && !openingLeaf.test(path)) continue
      const key = `${layerIndex}:${path}`
      if (seen.has(key)) return []
      seen.add(key)
      const target = slot(layer.plan, path)
      check(target, 'issue does not identify an existing leaf')
      const current = target.owner[target.key]
      const prior = slot(parents.get(layer.key)!.plan, path)
      const parent = prior?.owner[prior.key]
      const allowed = choices(path, current, parent, layer.plan)
      check(allowed.length > 0, 'no bounded correction available for issue')
      return [{ layer, target, allowed, view: { layer: layerIndex, path, current: project(current), parentAtSamePath: project(parent), allowed } }]
    }
    throw new Error('unsupported or unscoped issue; no structural repairs permitted')
  })
}

/** Returns an unadmitted candidate manifest. The caller re-runs full strict+formal checks and
 * assesses it with the ORIGINAL harness termination/coverage; this routine never creates a final. */
export async function repairPortfolioOnce(opts: StrictRepairOptions, call: (opts: LlmCallOptions) => Promise<LlmCallResult> = chatCompletion): Promise<string> {
  check(integer(opts.round) && opts.round > 0 && opts.model?.trim(), 'invalid repair round or model')
  const timeoutMs = opts.timeoutMs ?? Number(process.env.LLM_TIMEOUT_MS ?? 1_200_000)
  check(integer(timeoutMs) && timeoutMs > 0 && timeoutMs <= 2_147_483_647, 'invalid repair timeout')
  check(opts.maxTokens === undefined || integer(opts.maxTokens) && opts.maxTokens > 0, 'invalid output cap')
  check(opts.temperature === undefined || Number.isFinite(opts.temperature), 'invalid temperature')
  check(opts.seed === undefined || Number.isSafeInteger(opts.seed), 'invalid sampling seed')
  await mkdir(dirname(resolve(opts.outDir)), { recursive: true })
  await mkdir(opts.outDir) // Atomic claim BEFORE any request. No resume, retry, or overwrite.
  let requests = 0
  let inputTokens: number | null = null
  let outputTokens: number | null = null
  let status = 'rejected'
  try {
    const candidate = await readLayers(opts.candidateManifest)
    const parents = new Map((await readLayers(opts.parentManifest)).layers.map(l => [l.key, l]))
    check(parents.size === candidate.layers.length && candidate.layers.every(l => {
      const p = parents.get(l.key)
      return p && p.deck === l.deck && isDeepStrictEqual(p.plan.context, l.plan.context)
        && (l.plan.planId === p.plan.planId || l.plan.parentPlanId === p.plan.planId)
    }), 'parent and candidate lineage, contexts or bindings differ')
    const targets = targetsFor(opts.issues, candidate.layers, parents)
    check(targets.length <= 2, 'repair exceeds the two-edit limit')
    const expected = { gameVersion: 'v4.0.0', deckCode: parents.get('general')!.plan.context.deckCode }
    // Do not trust an issue file to authorize edits to a valid leaf. Compare only
    // canonical paths, never model-facing text, against fresh checks of the raw JSON.
    for (const layer of candidate.layers) {
      const actual = new Set(validateStrictPlan(layer.plan, expected).issues.map(i => i.path))
      const scoped = targets.filter(t => t.layer === layer)
      check(actual.size === scoped.length && scoped.every(t => actual.has(t.view.path)), 'reported issues do not match all current strict failures')
    }
    if (call === chatCompletion) check(process.env.OPENAI_API_KEY?.trim() && process.env.OPENAI_BASE_URL?.trim() && opts.model === process.env.OPENAI_MODEL, 'missing or mismatched injected model configuration')
    const onRequest = () => {
      check(requests === 0, 'strict repair already consumed')
      // Durable pre-dispatch reservation: if this process dies, do NOT issue a replacement request.
      writeFileSync(join(opts.outDir, 'repair-request.json'), json({ requests: 1 }), exclusive)
      requests++
    }
    if (call !== chatCompletion) onRequest() // A supplied transport is one invocation (e.g. a deterministic offline substitute).
    const pending = call({ model: opts.model, timeoutMs, singleRequest: true, visibleContentOnly: true,
      ...(call === chatCompletion ? { onRequest } : {}), maxTokens: opts.maxTokens, temperature: opts.temperature,
      seed: opts.seed, thinking: opts.thinking ?? true, reasoningEffort: opts.reasoningEffort, stream: opts.stream,
      system: 'Repair only the listed invalid public GamePlanV1 leaves. Each allowed list is indexed from 0. Return only {"choices":[index,...]} in the given order. If no correction preserves the intended rule, return {"choices":[]}. This is not a strategy revision or final review.',
      user: JSON.stringify(targets.map(t => t.view)),
    })
    // fetch enforces the same timeout on the real connection. Also bound waiting on
    // an injected responder, and never land its result if it returns after the deadline.
    let timer: NodeJS.Timeout | undefined
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('strict repair timed out')), timeoutMs)
    })
    const response = await Promise.race([pending, deadline]).finally(() => clearTimeout(timer))
    const usage = response.usage
    inputTokens = integer(usage?.prompt_tokens) ? usage.prompt_tokens : null
    outputTokens = integer(usage?.completion_tokens) ? usage.completion_tokens : null
    check(!response.refusal && (!response.finishReason || response.finishReason === 'stop'), 'incomplete or refused repair response')
    let answer: unknown
    try { answer = JSON.parse(response.content) } catch { throw new Error('repair response is not strict JSON') }
    check(object(answer) && Object.keys(answer).length === 1 && Array.isArray(answer.choices) && answer.choices.length === targets.length, 'repair must select exactly one correction per target')
    const touched = new Set<Layer>()
    for (const [i, choice] of answer.choices.entries()) {
      const { layer, target, allowed } = targets[i]!
      check(integer(choice) && choice < allowed.length, 'repair outside allowlist')
      target.owner[target.key] = allowed[choice]
      touched.add(layer)
    }
    check(candidate.layers.every(l => validateStrictPlan(l.plan, expected).ok), 'whole candidate still fails strict validation')
    const tag = `r${opts.round}`
    await mkdir(join(opts.outDir, 'plans'))
    const refs: string[] = []
    for (const [i, layer] of candidate.layers.entries()) {
      if (touched.has(layer)) applyReflectLineage(layer.plan, { publishedPlan: parents.get(layer.key)!.plan, workingTreePlanId: layer.plan.planId })
      // Numeric output aliases never use a label as a filesystem path.
      const ref = `plans/${i ? `single.${i - 1}` : 'general'}.${tag}.json`
      refs.push(ref)
      await writeFile(join(opts.outDir, ref), json(layer.plan), exclusive)
    }
    const [, ...singles] = candidate.layers
    const bytes = json({ ...candidate.manifest, generalPlan: refs[0], singles: candidate.manifest.singles.map((s, i) => ({ ...s, planRef: refs[i + 1] })),
      lineage: { generalId: candidate.layers[0]!.plan.planId, singles: Object.fromEntries(singles.map(l => [l.key.slice('single:'.length), l.plan.planId])) } })
    const result = join(opts.outDir, 'portfolio.json')
    await writeFile(join(opts.outDir, `portfolio.${tag}.json`), bytes, exclusive)
    await writeFile(result, bytes, exclusive)
    status = 'candidate-written'
    return result
  } finally {
    await writeFile(join(opts.outDir, 'repair-usage.json'), json({ status, requests, inputTokens, outputTokens }), exclusive)
  }
}

async function main() {
  const { values: v } = parseArgs({ options: {
    'candidate-manifest': { type: 'string' }, 'parent-manifest': { type: 'string' }, 'out-dir': { type: 'string' },
    'issues-file': { type: 'string' }, round: { type: 'string' }, model: { type: 'string' },
    'timeout-ms': { type: 'string' }, 'max-tokens': { type: 'string' }, temperature: { type: 'string' }, seed: { type: 'string' },
    'thinking-effort': { type: 'string' }, 'no-thinking': { type: 'boolean' }, stream: { type: 'boolean' },
  } })
  check(v['candidate-manifest'] && v['parent-manifest'] && v['out-dir'] && v['issues-file'] && v.model && v.round, 'missing required repair flag')
  await repairPortfolioOnce({ candidateManifest: v['candidate-manifest'], parentManifest: v['parent-manifest'], outDir: v['out-dir'], round: Number(v.round),
    issues: JSON.parse(await readFile(v['issues-file'], 'utf8')), model: v.model, thinking: !v['no-thinking'], reasoningEffort: v['thinking-effort'], stream: v.stream,
    maxTokens: v['max-tokens'] === undefined ? undefined : Number(v['max-tokens']), seed: v.seed === undefined ? undefined : Number(v.seed),
    temperature: v.temperature === undefined ? undefined : Number(v.temperature), timeoutMs: v['timeout-ms'] === undefined ? undefined : Number(v['timeout-ms']),
  })
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  // Never echo a provider error body, credential, local path or input line through the CLI.
  try { await main() } catch { console.error('Strict repair failed; no admission. Inspect attempt accounting locally.'); process.exitCode = 1 }
}
