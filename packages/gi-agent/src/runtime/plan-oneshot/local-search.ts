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

/**
 * Bounded, zero-omniscience public-state local search (`LocalSearchV1`).
 *
 * Uses strictly public game-view state via `openPublicCloneFromView` + `slateOfActor` +
 * `stepPublicClone` (never touching hidden opponent hands, decks, or unrevealed dice) to run
 * a shallow beam search with a model-authored declarative leaf evaluator (`leafWeights`).
 */

import type { CharacterState, GameData, GameState, PlayerState } from "@gi-tcg/core"
import type { Notification } from "@gi-tcg/typings"
import type { RpcAction } from "./action-match.js"
import { DICE_TYPE_BY_ELEMENT, elementOfCharacterDefId, evaluateWhenAll, type PbViewState, type PlanFieldContext } from "./fields.js"
import type {
  LocalSearchActionKindV1,
  LocalSearchLeafWeightsV1,
  LocalSearchPruningV1,
  LocalSearchTriggerKindV1,
  LocalSearchV1,
} from "./game-plan-v1.js"
import { isImmediateDiceProducerPlay } from "./tactical-card-guard.js"
import {
  effectiveActorOf,
  openPublicCloneFromView,
  slateOfActor,
  stepPublicClone,
  type PublicActionRef,
  type PublicClone,
  type TacticalSide,
} from "./tactical-public-engine.js"

/** Hard runtime & validation upper bounds for `LocalSearchV1`. */
export const MAX_LOCAL_SEARCH_DEPTH = 3
export const MAX_LOCAL_SEARCH_BEAM_WIDTH = 4
export const MAX_LOCAL_SEARCH_NODES = 24
export const MAX_LOCAL_SEARCH_FAST_CHAIN = 2
export const MAX_LOCAL_SEARCH_PER_GAME = 16
export const DEFAULT_LOCAL_SEARCH_PER_GAME = 8
export const MAX_LOCAL_SEARCH_WEIGHT_ABS = 1000
export const MAX_OPPONENT_REPLY_CANDIDATES = 2

const LIBEN_DEF_ID = 322008

export const ALLOWED_LOCAL_SEARCH_TRIGGERS: readonly LocalSearchTriggerKindV1[] = [
  "on_action",
  "on_rule_match",
  "on_fallback",
  "on_dice_producer",
]

export const ALLOWED_LOCAL_SEARCH_ACTION_KINDS: readonly LocalSearchActionKindV1[] = [
  "useSkill",
  "playCard",
  "switchActive",
  "elementalTuning",
  "declareEnd",
]

export const ALLOWED_LOCAL_SEARCH_KEYS: readonly string[] = [
  "enabled",
  "triggers",
  "when",
  "maxDepth",
  "beamWidth",
  "maxNodes",
  "maxSearchesPerGame",
  "fastChainLimit",
  "includeOpponentReply",
  "overrideMargin",
  "candidateKinds",
  "pruning",
  "leafWeights",
]

export const ALLOWED_LOCAL_SEARCH_PRUNING_KEYS: readonly string[] = [
  "skipWastedDiceProducers",
  "pruneUselessTuning",
  "noImmediateSwitchBack",
]

export const ALLOWED_LOCAL_SEARCH_WEIGHT_KEYS: readonly (keyof LocalSearchLeafWeightsV1)[] = [
  "hpDiff",
  "killDiff",
  "energyDiff",
  "shieldDiff",
  "summonDiff",
  "supportDiff",
  "diceDiff",
  "alignedDiceDiff",
  "handDiff",
  "oppAuraBonus",
  "wastedDicePenalty",
  "diceGainUtilizationBonus",
]

export interface LocalSearchTrace {
  ran: boolean
  trigger: LocalSearchTriggerKindV1 | null
  abstainReason?: string
  nodesExpanded: number
  maxDepthReached: number
  baselineScore: number | null
  bestScore: number | null
  margin: number | null
  overridden: boolean
  baselineActionCase: string
  bestActionCase?: string
  bestSequenceCases?: string[]
  durationMs: number
}

export interface LocalSearchActionCandidate {
  index: number
  action: RpcAction
}

export interface LocalSearchOutcome {
  override: LocalSearchActionCandidate | null
  trace: LocalSearchTrace
}

export interface RunLocalSearchInput {
  config: LocalSearchV1
  view: PbViewState
  side: TacticalSide
  data: GameData
  gameVersion?: Parameters<typeof openPublicCloneFromView>[0]["gameVersion"]
  fieldCtx: PlanFieldContext
  isFallback: boolean
  validActions: readonly LocalSearchActionCandidate[]
  baseline: LocalSearchActionCandidate
}

interface SearchPathMetrics {
  readonly gainedDiceSteps: number
  readonly spentAfterGainSteps: number
  readonly switchedToIds: readonly number[]
}

interface BeamNode {
  readonly state: GameState
  readonly rootRef: PublicActionRef
  readonly sequenceCases: readonly string[]
  readonly depth: number
  readonly fastStreak: number
  readonly metrics: SearchPathMetrics
  score: number
  expanded: boolean
}

/** Numeric feature vector derived strictly from public `GameState` fields. */
export interface PublicLeafFeatures {
  hpDiff: number
  killDiff: number
  energyDiff: number
  shieldDiff: number
  summonDiff: number
  supportDiff: number
  diceDiff: number
  alignedDiceDiff: number
  handDiff: number
  oppAuraBonus: number
  wastedDicePenalty: number
  diceGainUtilizationBonus: number
}

function charShieldSum(player: PlayerState, char: CharacterState): number {
  const ownShield = char.entities.reduce((sum, entity) => sum + Number(entity.variables.shield ?? 0), 0)
  if (char.id !== player.activeCharacterId) return ownShield
  const combatShield = player.combatStatuses.reduce((sum, entity) => sum + Number(entity.variables.shield ?? 0), 0)
  return ownShield + combatShield
}

function totalShieldOf(player: PlayerState): number {
  return player.characters.reduce((sum, c) => (c.variables.alive ? sum + charShieldSum(player, c) : sum), 0)
}

function totalHpOf(player: PlayerState): number {
  return player.characters.reduce((sum, c) => sum + (c.variables.alive ? Number(c.variables.health ?? 0) : 0), 0)
}

function deadCountOf(player: PlayerState): number {
  return player.characters.reduce((sum, c) => sum + (c.variables.alive ? 0 : 1), 0)
}

function cappedEnergyOf(player: PlayerState): number {
  return player.characters.reduce((sum, c) => {
    if (!c.variables.alive) return sum
    const cap = Math.max(0, Number(c.variables.maxEnergy ?? 3))
    return sum + Math.min(cap, Math.max(0, Number(c.variables.energy ?? 0)))
  }, 0)
}

function alignedDiceCountOf(player: PlayerState): number {
  if (player.declaredEnd) return 0
  const active = player.characters.find((c) => c.id === player.activeCharacterId && c.variables.alive)
  const elem = active ? elementOfCharacterDefId(active.definition.id) : undefined
  const activeDiceType = elem ? DICE_TYPE_BY_ELEMENT[elem] : undefined
  return player.dice.filter(
    (d) => d === DICE_TYPE_BY_ELEMENT.omni || (activeDiceType !== undefined && d === activeDiceType),
  ).length
}

/**
 * Extracts strictly public features from `state` for `selfSide`.
 * Zero-omniscience guarantee: never touches `pile`, `initialPile`, or opponent card identities.
 */
export function extractPublicLeafFeatures(
  state: GameState,
  selfSide: TacticalSide,
  metrics: SearchPathMetrics = { gainedDiceSteps: 0, spentAfterGainSteps: 0, switchedToIds: [] },
  opts?: { skipWastedDiceProducers?: boolean },
): PublicLeafFeatures {
  const oppSide: TacticalSide = selfSide === 0 ? 1 : 0
  const me = state.players[selfSide]
  const opp = state.players[oppSide]
  const hasLiben = me.supports.some((s) => s.definition.id === LIBEN_DEF_ID)
  const unspentGainAtHorizon = Boolean(
    opts?.skipWastedDiceProducers && !hasLiben && metrics.gainedDiceSteps > 0 && metrics.spentAfterGainSteps === 0,
  )
  const usableSelfDice = me.declaredEnd || unspentGainAtHorizon ? 0 : me.dice.length
  const usableOppDice = opp.declaredEnd ? 0 : opp.dice.length
  const wastedSelfDice = me.declaredEnd
    ? (hasLiben ? Math.max(0, me.dice.length - 3) : me.dice.length)
    : (unspentGainAtHorizon ? me.dice.length : 0)
  const activeOpp = opp.characters.find((c) => c.id === opp.activeCharacterId && c.variables.alive)
  const oppAuraActive = activeOpp && Number(activeOpp.variables.aura ?? 0) !== 0 ? 1 : 0
  const utilizedGain = metrics.gainedDiceSteps > 0 && metrics.spentAfterGainSteps > 0 ? 1 : 0

  return {
    hpDiff: totalHpOf(me) - totalHpOf(opp),
    killDiff: deadCountOf(opp) - deadCountOf(me),
    energyDiff: cappedEnergyOf(me) - cappedEnergyOf(opp),
    shieldDiff: totalShieldOf(me) - totalShieldOf(opp),
    summonDiff: me.summons.length - opp.summons.length,
    supportDiff: me.supports.length - opp.supports.length,
    diceDiff: usableSelfDice - usableOppDice,
    alignedDiceDiff: alignedDiceCountOf(me) - usableOppDice,
    handDiff: me.hands.length - opp.hands.length,
    oppAuraBonus: oppAuraActive,
    wastedDicePenalty: wastedSelfDice,
    diceGainUtilizationBonus: utilizedGain,
  }
}

/** Scores a public `GameState` using the model-authored declarative `leafWeights`. */
export function evaluatePublicLeaf(
  state: GameState,
  selfSide: TacticalSide,
  weights: LocalSearchLeafWeightsV1,
  metrics?: SearchPathMetrics,
  opts?: { skipWastedDiceProducers?: boolean },
): number {
  const f = extractPublicLeafFeatures(state, selfSide, metrics, opts)
  let score = 0
  for (const key of ALLOWED_LOCAL_SEARCH_WEIGHT_KEYS) {
    const w = weights[key]
    if (typeof w === "number" && Number.isFinite(w) && w !== 0) {
      score += (key === "wastedDicePenalty" ? -w : w) * f[key]
    }
  }
  return score
}

/** Determines whether `config` triggers on this decision, returning the matched trigger or null. */
export function shouldTriggerLocalSearch(
  config: LocalSearchV1 | undefined,
  fieldCtx: PlanFieldContext,
  baselineAction: RpcAction,
  isFallback: boolean,
): LocalSearchTriggerKindV1 | null {
  if (!config || !config.enabled || config.triggers.length === 0) return null
  if (config.when && config.when.length > 0 && !evaluateWhenAll(config.when, fieldCtx)) {
    return null
  }
  const triggers = new Set(config.triggers)
  if (isImmediateDiceProducerPlay(baselineAction) && triggers.has("on_dice_producer")) {
    return "on_dice_producer"
  }
  if (isFallback && triggers.has("on_fallback")) return "on_fallback"
  if (!isFallback && triggers.has("on_rule_match")) return "on_rule_match"
  if (triggers.has("on_action")) return "on_action"
  return null
}

function sameIds(a: readonly number[] | undefined, b: readonly number[] | undefined): boolean {
  const xs = a ?? []
  const ys = b ?? []
  if (xs.length !== ys.length) return false
  for (let i = 0; i < xs.length; i++) {
    if (xs[i] !== ys[i]) return false
  }
  return true
}

/** Matches a Pb `Notification` action entry against a `PublicActionRef` from `slateOfActor`. */
export function pbActionMatchesPublicRef(
  entry: RpcAction,
  ref: PublicActionRef,
): boolean {
  const act = entry.action
  if (!act || act.$case !== ref.type) return false
  switch (act.$case) {
    case "useSkill":
      return act.value.skillDefinitionId === ref.definitionId && sameIds(act.value.targetIds, ref.targetIds)
    case "playCard":
      return (
        act.value.cardId === ref.cardId
        && act.value.cardDefinitionId === ref.definitionId
        && sameIds(act.value.targetIds, ref.targetIds)
      )
    case "switchActive":
      return act.value.characterId === ref.targetIds[0] && act.value.characterDefinitionId === ref.definitionId
    case "elementalTuning":
      return act.value.removedCardId === ref.cardId
    case "declareEnd":
      return true
    default:
      return false
  }
}

function isImmediateDiceProducerRef(ref: PublicActionRef): boolean {
  if (ref.type !== "playCard") return false
  return isImmediateDiceProducerPlay({
    action: {
      $case: "playCard",
      value: {
        cardDefinitionId: ref.definitionId,
        cardId: ref.cardId ?? 0,
        targetIds: [...ref.targetIds],
        willBeEffectless: false,
      },
    },
    autoSelectedDice: [],
    isFast: ref.fast,
    validity: 0,
    preview: [],
    requiredCost: [],
  } as unknown as RpcAction)
}

function totalCostOfRef(ref: PublicActionRef): number {
  return ref.cost.reduce((sum, c) => sum + c.count, 0)
}

function nextMetrics(
  prev: SearchPathMetrics,
  ref: PublicActionRef,
): SearchPathMetrics {
  const isProducer = isImmediateDiceProducerRef(ref)
  const spent = (ref.type === "useSkill" || (ref.type === "playCard" && !isProducer))
    && totalCostOfRef(ref) > 0
  return {
    gainedDiceSteps: prev.gainedDiceSteps + (isProducer ? 1 : 0),
    spentAfterGainSteps: prev.spentAfterGainSteps + (prev.gainedDiceSteps > 0 && spent ? 1 : 0),
    switchedToIds: ref.type === "switchActive" && ref.targetIds[0] !== undefined
      ? [...prev.switchedToIds, ref.targetIds[0]]
      : prev.switchedToIds,
  }
}

function filterCandidates(
  refs: readonly PublicActionRef[],
  pruning: LocalSearchPruningV1 | undefined,
  allowedKinds: ReadonlySet<LocalSearchActionKindV1> | null,
  metrics: SearchPathMetrics,
  alwaysKeepRef: PublicActionRef | null,
): PublicActionRef[] {
  const nonTuning = refs.filter((r) => r.type !== "elementalTuning" && r.type !== "declareEnd")
  let keptTuningRep = false
  return refs.filter((ref) => {
    if (alwaysKeepRef && ref.index === alwaysKeepRef.index) return true
    if (allowedKinds && !allowedKinds.has(ref.type)) return false
    if (pruning?.noImmediateSwitchBack && ref.type === "switchActive" && ref.targetIds[0] !== undefined) {
      if (metrics.switchedToIds.includes(ref.targetIds[0])) return false
    }
    if (ref.type === "elementalTuning") {
      if (pruning?.pruneUselessTuning && nonTuning.length > 0) return false
      if (keptTuningRep) return false
      keptTuningRep = true
    }
    return true
  })
}

function canExpandActorState(state: GameState, actorSide: TacticalSide): boolean {
  if (!state.players[0].characters.some((c) => c.variables.alive)) return false
  if (!state.players[1].characters.some((c) => c.variables.alive)) return false
  const player = state.players[actorSide]
  if (player.declaredEnd) return false
  return player.characters.some((c) => c.id === player.activeCharacterId && c.variables.alive)
}

async function applyGreedyOpponentReply(
  clone: PublicClone,
  state: GameState,
  selfSide: TacticalSide,
  weights: LocalSearchLeafWeightsV1,
  metrics: SearchPathMetrics,
  evalOpts: { skipWastedDiceProducers?: boolean },
  budgetRemaining: number,
): Promise<{ state: GameState; nodesUsed: number }> {
  const oppSide: TacticalSide = selfSide === 0 ? 1 : 0
  if (budgetRemaining <= 0) return { state, nodesUsed: 0 }
  if (!canExpandActorState(state, oppSide)) return { state, nodesUsed: 0 }
  let slate: Awaited<ReturnType<typeof slateOfActor>>
  try {
    slate = await slateOfActor(state)
  } catch {
    return { state, nodesUsed: 0 }
  }
  if (slate.actor !== oppSide || slate.actions.length === 0) return { state, nodesUsed: 0 }
  const firstSkill = slate.actions.find((a) => a.type === "useSkill")
  const firstPlay = slate.actions.find((a) => a.type === "playCard")
  const declareEnd = slate.actions.find((a) => a.type === "declareEnd")
  const pool: PublicActionRef[] = []
  for (const cand of [firstSkill ?? firstPlay, declareEnd]) {
    if (cand && !pool.some((p) => p.index === cand.index)) pool.push(cand)
  }
  if (pool.length === 0) pool.push(slate.actions[0]!)
  const capped = pool.slice(0, Math.min(MAX_OPPONENT_REPLY_CANDIDATES, budgetRemaining))
  let bestState = state
  let bestSelfScore = Number.POSITIVE_INFINITY
  let nodesUsed = 0
  for (const ref of capped) {
    nodesUsed++
    const res = await stepPublicClone(clone, ref, { state: slate.state })
    if (res.status !== "ok" || !res.state) continue
    const selfScore = evaluatePublicLeaf(res.state, selfSide, weights, metrics, evalOpts)
    if (selfScore < bestSelfScore) {
      bestSelfScore = selfScore
      bestState = res.state
    }
  }
  return { state: bestState, nodesUsed }
}

/**
 * Executes bounded, zero-omniscience beam lookahead on a public clone of `view` and returns
 * either the overridden candidate (if `bestScore - baselineScore > overrideMargin`) or null.
 */
export async function runLocalSearch(input: RunLocalSearchInput): Promise<LocalSearchOutcome> {
  const startedAt = performance.now()
  const { config, view, side, data, gameVersion, fieldCtx, isFallback, validActions, baseline } = input
  const baselineCase = baseline.action.action?.$case ?? ""
  const trigger = shouldTriggerLocalSearch(config, fieldCtx, baseline.action, isFallback)
  if (!trigger) {
    return {
      override: null,
      trace: {
        ran: false,
        trigger: null,
        nodesExpanded: 0,
        maxDepthReached: 0,
        baselineScore: null,
        bestScore: null,
        margin: null,
        overridden: false,
        baselineActionCase: baselineCase,
        durationMs: Math.round((performance.now() - startedAt) * 1000) / 1000,
      },
    }
  }

  const opened = openPublicCloneFromView({
    view,
    side,
    data,
    purpose: "action",
    ...(gameVersion !== undefined ? { gameVersion } : {}),
  })
  if (!opened.ok) {
    return {
      override: null,
      trace: {
        ran: false,
        trigger,
        abstainReason: `public-clone-failed:${opened.reason}`,
        nodesExpanded: 0,
        maxDepthReached: 0,
        baselineScore: null,
        bestScore: null,
        margin: null,
        overridden: false,
        baselineActionCase: baselineCase,
        durationMs: Math.round((performance.now() - startedAt) * 1000) / 1000,
      },
    }
  }

  const maxDepth = Math.max(1, Math.min(MAX_LOCAL_SEARCH_DEPTH, Math.floor(config.maxDepth)))
  const beamWidth = Math.max(1, Math.min(MAX_LOCAL_SEARCH_BEAM_WIDTH, Math.floor(config.beamWidth)))
  const maxNodes = Math.max(1, Math.min(MAX_LOCAL_SEARCH_NODES, Math.floor(config.maxNodes)))
  const fastChainLimit = Math.max(
    0,
    Math.min(MAX_LOCAL_SEARCH_FAST_CHAIN, Math.floor(config.fastChainLimit ?? MAX_LOCAL_SEARCH_FAST_CHAIN)),
  )
  const overrideMargin = Math.max(0, Number.isFinite(config.overrideMargin) ? (config.overrideMargin ?? 0) : 0)
  const allowedKinds = config.candidateKinds && config.candidateKinds.length > 0
    ? new Set(config.candidateKinds)
    : null

  if (!canExpandActorState(opened.clone.state, side)) {
    return {
      override: null,
      trace: {
        ran: false,
        trigger,
        abstainReason: "no-own-slate",
        nodesExpanded: 0,
        maxDepthReached: 0,
        baselineScore: null,
        bestScore: null,
        margin: null,
        overridden: false,
        baselineActionCase: baselineCase,
        durationMs: Math.round((performance.now() - startedAt) * 1000) / 1000,
      },
    }
  }
  let rootSlate: Awaited<ReturnType<typeof slateOfActor>>
  try {
    rootSlate = await slateOfActor(opened.clone.state)
  } catch {
    return {
      override: null,
      trace: {
        ran: false,
        trigger,
        abstainReason: "slate-error",
        nodesExpanded: 0,
        maxDepthReached: 0,
        baselineScore: null,
        bestScore: null,
        margin: null,
        overridden: false,
        baselineActionCase: baselineCase,
        durationMs: Math.round((performance.now() - startedAt) * 1000) / 1000,
      },
    }
  }
  if (rootSlate.actor !== side || rootSlate.actions.length === 0) {
    return {
      override: null,
      trace: {
        ran: false,
        trigger,
        abstainReason: "no-own-slate",
        nodesExpanded: 0,
        maxDepthReached: 0,
        baselineScore: null,
        bestScore: null,
        margin: null,
        overridden: false,
        baselineActionCase: baselineCase,
        durationMs: Math.round((performance.now() - startedAt) * 1000) / 1000,
      },
    }
  }

  const baselineRef = rootSlate.actions.find((r) => pbActionMatchesPublicRef(baseline.action, r)) ?? null
  if (!baselineRef) {
    return {
      override: null,
      trace: {
        ran: false,
        trigger,
        abstainReason: "baseline-unmatched-in-slate",
        nodesExpanded: 0,
        maxDepthReached: 0,
        baselineScore: null,
        bestScore: null,
        margin: null,
        overridden: false,
        baselineActionCase: baselineCase,
        durationMs: Math.round((performance.now() - startedAt) * 1000) / 1000,
      },
    }
  }

  const initMetrics: SearchPathMetrics = { gainedDiceSteps: 0, spentAfterGainSteps: 0, switchedToIds: [] }
  const rootCandidates = filterCandidates(
    rootSlate.actions,
    config.pruning,
    allowedKinds,
    initMetrics,
    baselineRef,
  )

  let nodesExpanded = 0
  let maxDepthReached = 0
  let frontier: BeamNode[] = []
  const allNodes: BeamNode[] = []
  const evalOpts = { skipWastedDiceProducers: config.pruning?.skipWastedDiceProducers === true }

  // Depth 1 expansion over root candidates (prioritize matched valid actions + baseline)
  const validMatchedRoots = rootCandidates.filter((r) => validActions.some((va) => pbActionMatchesPublicRef(va.action, r)))
  if (validMatchedRoots.length <= 1) {
    return {
      override: null,
      trace: {
        ran: false,
        trigger,
        abstainReason: "single-candidate",
        nodesExpanded: 0,
        maxDepthReached: 0,
        baselineScore: null,
        bestScore: null,
        margin: null,
        overridden: false,
        baselineActionCase: baselineCase,
        durationMs: Math.round((performance.now() - startedAt) * 1000) / 1000,
      },
    }
  }
  for (const ref of validMatchedRoots) {
    if (nodesExpanded >= maxNodes) break
    nodesExpanded++
    const step = await stepPublicClone(opened.clone, ref, { state: rootSlate.state })
    if (step.status !== "ok" || !step.state) continue
    maxDepthReached = Math.max(maxDepthReached, 1)
    const stateAfter: GameState = step.state
    const metrics = nextMetrics(initMetrics, ref)
    const score = evaluatePublicLeaf(stateAfter, side, config.leafWeights, metrics, evalOpts)
    const node: BeamNode = {
      state: stateAfter,
      rootRef: ref,
      sequenceCases: [ref.type],
      depth: 1,
      fastStreak: ref.fast && effectiveActorOf(stateAfter) === side ? 1 : 0,
      metrics,
      score,
      expanded: false,
    }
    frontier.push(node)
    allNodes.push(node)
  }

  // Subsequent plies up to maxDepth (or fastChainLimit)
  while (frontier.length > 0 && nodesExpanded < maxNodes) {
    frontier.sort((a, b) => b.score - a.score)
    const activeBeam = frontier.slice(0, beamWidth)
    const nextFrontier: BeamNode[] = []

    for (const parent of activeBeam) {
      if (nodesExpanded >= maxNodes) break
      const actor = effectiveActorOf(parent.state)
      if (actor !== side) continue
      const isFastContinuation = parent.fastStreak > 0 && parent.fastStreak <= fastChainLimit
      if (parent.depth >= maxDepth && !isFastContinuation) continue
      // Cap total fast extensions cleanly so bounded execution holds even on zero-cost card loops
      if (parent.depth >= maxDepth + MAX_LOCAL_SEARCH_FAST_CHAIN) continue
      if (!canExpandActorState(parent.state, side)) continue

      let childSlate: Awaited<ReturnType<typeof slateOfActor>>
      try {
        childSlate = await slateOfActor(parent.state)
      } catch {
        continue
      }
      if (childSlate.actor !== side || childSlate.actions.length === 0) continue
      const childCandidates = filterCandidates(
        childSlate.actions,
        config.pruning,
        allowedKinds,
        parent.metrics,
        null,
      )

      for (const ref of childCandidates) {
        if (nodesExpanded >= maxNodes) break
        // Avoid expanding duplicate elementalTuning paths beyond beam needs
        if (ref.type === "elementalTuning" && parent.sequenceCases[parent.sequenceCases.length - 1] === "elementalTuning") {
          continue
        }
        nodesExpanded++
        const step = await stepPublicClone(opened.clone, ref, { state: childSlate.state })
        if (step.status !== "ok" || !step.state) continue
        parent.expanded = true
        const nextDepth = parent.depth + 1
        maxDepthReached = Math.max(maxDepthReached, nextDepth)
        const stateAfter: GameState = step.state
        const metrics = nextMetrics(parent.metrics, ref)
        const score = evaluatePublicLeaf(stateAfter, side, config.leafWeights, metrics, evalOpts)
        const childNode: BeamNode = {
          state: stateAfter,
          rootRef: parent.rootRef,
          sequenceCases: [...parent.sequenceCases, ref.type],
          depth: nextDepth,
          fastStreak: ref.fast && effectiveActorOf(stateAfter) === side ? parent.fastStreak + 1 : 0,
          metrics,
          score,
          expanded: false,
        }
        nextFrontier.push(childNode)
        allNodes.push(childNode)
      }
    }
    frontier = nextFrontier
  }

  // True leaf backup: only unexpanded leaf nodes contribute to each root candidate's score.
  const bestPerRoot = new Map<number, BeamNode>()
  for (const node of allNodes) {
    if (node.expanded) continue
    const prev = bestPerRoot.get(node.rootRef.index)
    if (!prev || node.score > prev.score) bestPerRoot.set(node.rootRef.index, node)
  }

  const baselineNode = bestPerRoot.get(baselineRef.index)
  if (!baselineNode) {
    return {
      override: null,
      trace: {
        ran: false,
        trigger,
        abstainReason: "baseline-step-rejected",
        nodesExpanded,
        maxDepthReached,
        baselineScore: null,
        bestScore: null,
        margin: null,
        overridden: false,
        baselineActionCase: baselineCase,
        durationMs: Math.round((performance.now() - startedAt) * 1000) / 1000,
      },
    }
  }

  // Selective opponent reply: apply once after beam search on top-2 distinct candidates ending on opponent turn.
  if (config.includeOpponentReply) {
    const sorted = [...bestPerRoot.values()].sort((a, b) => b.score - a.score)
    const evalSet: BeamNode[] = []
    for (const c of sorted) {
      if (evalSet.length >= 2) break
      evalSet.push(c)
    }
    if (!evalSet.includes(baselineNode)) evalSet.push(baselineNode)
    for (const node of evalSet) {
      if (nodesExpanded >= maxNodes) break
      if (effectiveActorOf(node.state) === side) continue
      const reply = await applyGreedyOpponentReply(
        opened.clone,
        node.state,
        side,
        config.leafWeights,
        node.metrics,
        evalOpts,
        maxNodes - nodesExpanded,
      )
      nodesExpanded += reply.nodesUsed
      node.score = evaluatePublicLeaf(reply.state, side, config.leafWeights, node.metrics, evalOpts)
    }
  }

  let bestNode = baselineNode
  for (const candidate of bestPerRoot.values()) {
    if (candidate.score > bestNode.score) {
      bestNode = candidate
    }
  }

  const margin = Math.round((bestNode.score - baselineNode.score) * 1e6) / 1e6
  let override: LocalSearchActionCandidate | null = null
  if (bestNode.rootRef.index !== baselineRef.index && margin > overrideMargin) {
    const matched = validActions.find((va) => pbActionMatchesPublicRef(va.action, bestNode.rootRef))
    if (matched) override = matched
  }

  return {
    override,
    trace: {
      ran: true,
      trigger,
      nodesExpanded,
      maxDepthReached,
      baselineScore: Math.round(baselineNode.score * 1e6) / 1e6,
      bestScore: Math.round(bestNode.score * 1e6) / 1000000,
      margin,
      overridden: override !== null,
      baselineActionCase: baselineCase,
      bestActionCase: bestNode.rootRef.type,
      bestSequenceCases: [...bestNode.sequenceCases],
      durationMs: Math.round((performance.now() - startedAt) * 1000) / 1000,
    },
  }
}
