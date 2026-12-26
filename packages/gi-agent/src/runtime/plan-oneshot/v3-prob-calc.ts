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
 * Exact, deterministic, zero-sampling probability calculation tools for v3-tool.
 *
 * Three read-only feasibility calculators:
 * 1. calcDiceFeasibility: exact multinomial/DP over 8-sided dice (7 elements + omni),
 *    rerolls, aligned (same-color) vs specific-element costs, and tuning distributions.
 * 2. calcDrawFeasibility: exact two-stage hypergeometric opening + switchHands mulligan
 *    (with engine twin-skip filtering) + extra draws and failure bottleneck breakdown.
 * 3. calcOppHoldProb: exact hypergeometric opponent hidden-hand hold probabilities over
 *    known opponent deck lists across declared game-state scenarios.
 */

import type { Version } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { staticDecode } from "@gi-tcg/assets-manager"
import {
  buildKeyResponseCardDefinitionIds,
  type KeyResponseCardDefinitionIds,
} from "../../learning/rl/static-priors.js"
import { probHoldAtLeastOne } from "./dice-prior.js"

export const V3_PROB_TOOLS = [
  "calc_dice_feasibility",
  "calc_draw_feasibility",
  "calc_opp_hold_prob",
] as const
export type V3ProbTool = (typeof V3_PROB_TOOLS)[number]

/** Hard state-space ceiling; exceeding it fails closed with budget_exceeded (never Monte Carlo). */
export const V3_PROB_MAX_STATES = 65536

export const V3_PROB_DICE_ELEMENTS = [
  "cryo",
  "hydro",
  "pyro",
  "electro",
  "anemo",
  "geo",
  "dendro",
] as const
export type V3ProbDiceElement = (typeof V3_PROB_DICE_ELEMENTS)[number]

export const V3_PROB_RESPONSE_BUCKETS = ["heal", "diceFix", "swap", "burst"] as const
export type V3ProbResponseBucket = (typeof V3_PROB_RESPONSE_BUCKETS)[number]

const N_FACES = 8
const N_ELEM_FACES = 7
const OMNI_INDEX = 7

const ELEM_TO_INDEX: Readonly<Record<V3ProbDiceElement, number>> = {
  cryo: 0,
  hydro: 1,
  pyro: 2,
  electro: 3,
  anemo: 4,
  geo: 5,
  dendro: 6,
}

// ── Shared Combinatorics ──────────────────────────────────────────────────

function binomial(n: number, k: number): number {
  if (k < 0 || k > n) return 0
  const kk = Math.min(k, n - k)
  let r = 1
  for (let i = 1; i <= kk; i++) {
    r = (r * (n - kk + i)) / i
  }
  return r
}

function binomialInt(n: number, k: number): number {
  return Math.round(binomial(n, k))
}

function* compositions(total: number, parts: number): Generator<number[]> {
  if (parts === 1) {
    yield [total]
    return
  }
  for (let first = 0; first <= total; first++) {
    for (const rest of compositions(total - first, parts - 1)) {
      yield [first, ...rest]
    }
  }
}

const FACTORIAL: readonly number[] = (() => {
  const t = [1]
  for (let i = 1; i <= 20; i++) t.push(t[i - 1]! * i)
  return t
})()

function factorial(n: number): number {
  if (n <= 20) return FACTORIAL[n]!
  let r = FACTORIAL[20]!
  for (let i = 21; i <= n; i++) r *= i
  return r
}

function weightedMultinomialProb(vec: readonly number[], weights: readonly number[], denomBase: number): number {
  const total = vec.reduce((a, b) => a + b, 0)
  let coeff = factorial(total)
  let prod = 1
  for (let i = 0; i < vec.length; i++) {
    const c = vec[i]!
    coeff /= factorial(c)
    if (c > 0) prod *= (weights[i]! / denomBase) ** c
  }
  return coeff * prod
}

function roundProb(p: number): number {
  return Math.round(Math.max(0, Math.min(1, p)) * 1_000_000) / 1_000_000
}

function roundMetric(v: number): number {
  return Math.round(v * 10_000) / 10_000
}

// ── 1. calc_dice_feasibility ──────────────────────────────────────────────

export type DiceRequirementSpec =
  | { readonly kind: "specific"; readonly element: V3ProbDiceElement; readonly count: number }
  | { readonly kind: "aligned"; readonly count: number }
  | { readonly kind: "unaligned"; readonly count: number }

export interface CalcDiceFeasibilityInput {
  readonly diceCount?: number
  readonly rerolls?: 0 | 1 | 2
  readonly requirements: readonly DiceRequirementSpec[]
  readonly maxTunings?: number
  readonly fixedOmni?: number
}

export interface CalcDiceTuningEntry {
  readonly maxTunings: number
  readonly probability: number
}

export type CalcDiceFeasibilityResult =
  | {
      readonly ok: true
      readonly tool: "calc_dice_feasibility"
      readonly modelVersion: "exact-dice-dp/1"
      readonly diceCount: number
      readonly rerolls: 0 | 1 | 2
      readonly fixedOmni: number
      readonly totalRequiredDice: number
      readonly pDirect: number
      readonly pAfterReroll: number
      readonly tuningDist: readonly CalcDiceTuningEntry[]
      readonly expectedTunings: number | null
      readonly rerollPolicyNote: string
      readonly basisNote: string
    }
  | {
      readonly ok: false
      readonly tool: "calc_dice_feasibility"
      readonly code: "invalid_input" | "budget_exceeded"
      readonly detail: string
    }

function minTuningsForVector(
  elemCounts: readonly number[],
  omniTotal: number,
  specificReq: readonly number[],
  alignedCounts: readonly number[],
): number {
  if (alignedCounts.length === 0) {
    let deficit = 0
    for (let e = 0; e < N_ELEM_FACES; e++) {
      const need = specificReq[e]!
      if (need > elemCounts[e]!) deficit += need - elemCounts[e]!
    }
    return Math.max(0, deficit - omniTotal)
  }
  let best = Number.POSITIVE_INFINITY
  const tryAssign = (idx: number, req: number[]): void => {
    if (idx === alignedCounts.length) {
      let deficit = 0
      for (let e = 0; e < N_ELEM_FACES; e++) {
        const need = req[e]!
        if (need > elemCounts[e]!) deficit += need - elemCounts[e]!
      }
      const t = Math.max(0, deficit - omniTotal)
      if (t < best) best = t
      return
    }
    const amt = alignedCounts[idx]!
    for (let e = 0; e < N_ELEM_FACES; e++) {
      req[e]! += amt
      tryAssign(idx + 1, req)
      req[e]! -= amt
    }
  }
  tryAssign(0, [...specificReq])
  return best
}

function summarizeTunings(
  tuningProbs: ReadonlyMap<number, number>,
  maxTunings: number,
): { readonly pZero: number; readonly tuningDist: CalcDiceTuningEntry[]; readonly expectedTunings: number } {
  let expected = 0
  for (const [t, p] of tuningProbs) {
    expected += t * p
  }
  const tuningDist: CalcDiceTuningEntry[] = []
  let cum = 0
  for (let m = 0; m <= maxTunings; m++) {
    cum += tuningProbs.get(m) ?? 0
    tuningDist.push({ maxTunings: m, probability: roundProb(cum) })
  }
  const pZero = roundProb(tuningProbs.get(0) ?? 0)
  return { pZero, tuningDist, expectedTunings: roundMetric(expected) }
}

function addProb(map: Map<number, number>, key: number, p: number): void {
  if (p <= 0) return
  map.set(key, (map.get(key) ?? 0) + p)
}

function singleSpecificTuningProbs(
  diceCount: number,
  rerolls: 0 | 1 | 2,
  reqCount: number,
  fixedOmni: number,
): Map<number, number> {
  const pSingle = 2 / 8
  const q = 1 - (1 - pSingle) ** (1 + rerolls)
  const out = new Map<number, number>()
  for (let u = 0; u <= diceCount; u++) {
    const p = binomial(diceCount, u) * q ** u * (1 - q) ** (diceCount - u)
    const tunings = Math.max(0, reqCount - (u + fixedOmni))
    addProb(out, tunings, p)
  }
  return out
}

function singleAlignedTuningProbs(
  diceCount: number,
  rerolls: 0 | 1 | 2,
  reqCount: number,
  fixedOmni: number,
): Map<number, number> {
  // Exact (omni, maxElemCount) joint state distribution.
  let joint = Array.from({ length: diceCount + 1 }, () => new Array<number>(diceCount + 1).fill(0))
  const uniformWeights = new Array<number>(N_FACES).fill(1)
  for (const vec of compositions(diceCount, N_FACES)) {
    const p = weightedMultinomialProb(vec, uniformWeights, N_FACES)
    let maxC = 0
    for (let e = 0; e < N_ELEM_FACES; e++) {
      if (vec[e]! > maxC) maxC = vec[e]!
    }
    joint[vec[OMNI_INDEX]!]![maxC]! += p
  }

  // Greedy policy: keep all omni + largest element group, reroll remaining dice.
  // Once c + omni + fixedOmni >= reqCount, kept dice already guarantee 0 tunings.
  for (let step = 0; step < rerolls; step++) {
    const next = Array.from({ length: diceCount + 1 }, () => new Array<number>(diceCount + 1).fill(0))
    for (let omni = 0; omni <= diceCount; omni++) {
      for (let c = 0; c <= diceCount - omni; c++) {
        const pState = joint[omni]![c]!
        if (pState <= 0) continue
        const r = diceCount - c - omni
        if (r === 0 || c + omni + fixedOmni >= reqCount) {
          next[omni]![c]! += pState
          continue
        }
        for (const nv of compositions(r, N_FACES)) {
          const pInner = weightedMultinomialProb(nv, uniformWeights, N_FACES)
          const newOmni = omni + nv[OMNI_INDEX]!
          let newMax = c + nv[0]!
          for (let e = 1; e < N_ELEM_FACES; e++) {
            if (nv[e]! > newMax) newMax = nv[e]!
          }
          next[newOmni]![newMax]! += pState * pInner
        }
      }
    }
    joint = next
  }

  const out = new Map<number, number>()
  for (let omni = 0; omni <= diceCount; omni++) {
    for (let c = 0; c <= diceCount - omni; c++) {
      const pState = joint[omni]![c]!
      if (pState <= 0) continue
      const tunings = Math.max(0, reqCount - (c + omni + fixedOmni))
      addProb(out, tunings, pState)
    }
  }
  return out
}

function multiSpecificTuningProbs(
  diceCount: number,
  rerolls: 0 | 1 | 2,
  reqList: readonly { readonly elemIdx: number; readonly count: number }[],
  fixedOmni: number,
): Map<number, number> | null {
  const rCount = reqList.length
  const nBuckets = rCount + 2 // [req_0..req_{R-1}, omni, other]
  const stateCount = binomialInt(diceCount + nBuckets - 1, nBuckets - 1)
  if (stateCount > V3_PROB_MAX_STATES) return null

  const weights = [...new Array<number>(rCount + 1).fill(1), N_ELEM_FACES - rCount]
  const fullWeights = weights

  // Key by kept vector [kept_0..kept_{R-1}, kept_omni] for fast DP transitions.
  let stateDist = new Map<string, { readonly kept: number[]; prob: number }>()
  const keyOf = (kept: readonly number[]): string => kept.join(",")

  for (const vec of compositions(diceCount, nBuckets)) {
    const p = weightedMultinomialProb(vec, fullWeights, N_FACES)
    const kept = new Array<number>(rCount + 1)
    for (let i = 0; i < rCount; i++) kept[i] = Math.min(vec[i]!, reqList[i]!.count)
    kept[rCount] = vec[rCount]!
    const k = keyOf(kept)
    const prev = stateDist.get(k)
    if (prev === undefined) stateDist.set(k, { kept, prob: p })
    else prev.prob += p
  }

  for (let step = 0; step < rerolls; step++) {
    const next = new Map<string, { readonly kept: number[]; prob: number }>()
    for (const entry of stateDist.values()) {
      const keptSum = entry.kept.reduce((a, b) => a + b, 0)
      const r = diceCount - keptSum
      let deficit = 0
      for (let i = 0; i < rCount; i++) deficit += Math.max(0, reqList[i]!.count - entry.kept[i]!)
      if (r === 0 || deficit <= entry.kept[rCount]! + fixedOmni) {
        const k = keyOf(entry.kept)
        const prev = next.get(k)
        if (prev === undefined) next.set(k, { kept: entry.kept, prob: entry.prob })
        else prev.prob += entry.prob
        continue
      }
      for (const nv of compositions(r, nBuckets)) {
        const pInner = weightedMultinomialProb(nv, fullWeights, N_FACES)
        const newKept = new Array<number>(rCount + 1)
        for (let i = 0; i < rCount; i++) newKept[i] = Math.min(entry.kept[i]! + nv[i]!, reqList[i]!.count)
        newKept[rCount] = entry.kept[rCount]! + nv[rCount]!
        const k = keyOf(newKept)
        const prev = next.get(k)
        if (prev === undefined) next.set(k, { kept: newKept, prob: entry.prob * pInner })
        else prev.prob += entry.prob * pInner
      }
    }
    stateDist = next
  }

  const out = new Map<number, number>()
  for (const entry of stateDist.values()) {
    let deficit = 0
    for (let i = 0; i < rCount; i++) deficit += Math.max(0, reqList[i]!.count - entry.kept[i]!)
    const tunings = Math.max(0, deficit - (entry.kept[rCount]! + fixedOmni))
    addProb(out, tunings, entry.prob)
  }
  return out
}

function fullMixedTuningProbsDirect(
  diceCount: number,
  specificReq: readonly number[],
  alignedCounts: readonly number[],
  fixedOmni: number,
): Map<number, number> | null {
  const stateCount = binomialInt(diceCount + N_FACES - 1, N_FACES - 1)
  if (stateCount > V3_PROB_MAX_STATES) return null
  const uniformWeights = new Array<number>(N_FACES).fill(1)
  const out = new Map<number, number>()
  for (const vec of compositions(diceCount, N_FACES)) {
    const p = weightedMultinomialProb(vec, uniformWeights, N_FACES)
    const tunings = minTuningsForVector(vec.slice(0, N_ELEM_FACES), vec[OMNI_INDEX]! + fixedOmni, specificReq, alignedCounts)
    addProb(out, tunings, p)
  }
  return out
}

function oneSpecificOneAlignedTuningProbs(
  diceCount: number,
  rerolls: 0 | 1 | 2,
  specElemIdx: number,
  specCount: number,
  alignedCount: number,
  fixedOmni: number,
): Map<number, number> {
  // Collapse symmetric non-spec elements 1..6 via state (cSpec, maxOther, omni).
  let dist = Array.from({ length: diceCount + 1 }, () =>
    Array.from({ length: diceCount + 1 }, () => new Array<number>(diceCount + 1).fill(0)),
  )
  const uniformWeights = new Array<number>(N_FACES).fill(1)
  for (const vec of compositions(diceCount, N_FACES)) {
    const p = weightedMultinomialProb(vec, uniformWeights, N_FACES)
    const cSpec = vec[specElemIdx]!
    let maxOther = 0
    for (let e = 0; e < N_ELEM_FACES; e++) {
      if (e !== specElemIdx && vec[e]! > maxOther) maxOther = vec[e]!
    }
    dist[cSpec]![maxOther]![vec[OMNI_INDEX]!]! += p
  }

  const minTuningsState = (cSpec: number, maxOther: number, omni: number): number => {
    const totalOmni = omni + fixedOmni
    // Option A: aligned stacks onto specElem
    const tStack = Math.max(0, Math.max(0, specCount + alignedCount - cSpec) - totalOmni)
    // Option B: aligned uses the largest non-spec element group
    const tSplit = Math.max(0, Math.max(0, specCount - cSpec) + Math.max(0, alignedCount - maxOther) - totalOmni)
    return Math.min(tStack, tSplit)
  }

  for (let step = 0; step < rerolls; step++) {
    const next = Array.from({ length: diceCount + 1 }, () =>
      Array.from({ length: diceCount + 1 }, () => new Array<number>(diceCount + 1).fill(0)),
    )
    for (let cSpec = 0; cSpec <= diceCount; cSpec++) {
      for (let maxOther = 0; maxOther <= diceCount - cSpec; maxOther++) {
        for (let omni = 0; omni <= diceCount - cSpec - maxOther; omni++) {
          const pState = dist[cSpec]![maxOther]![omni]!
          if (pState <= 0) continue
          if (minTuningsState(cSpec, maxOther, omni) === 0) {
            next[cSpec]![maxOther]![omni]! += pState
            continue
          }
          // Greedy keep: keep up to specCount on specElem, or if spec+aligned >= maxOther vs split, keep
          // min(cSpec, specCount) + maxOther (unless stack is already closer than split).
          const deficitStack = Math.max(0, specCount + alignedCount - cSpec)
          const deficitSplit = Math.max(0, specCount - cSpec) + Math.max(0, alignedCount - maxOther)
          const keepSpec = deficitStack <= deficitSplit ? Math.min(cSpec, specCount + alignedCount) : Math.min(cSpec, specCount)
          const keepOther = deficitStack <= deficitSplit ? 0 : Math.min(maxOther, alignedCount)
          const r = diceCount - keepSpec - keepOther - omni
          if (r === 0) {
            next[keepSpec]![keepOther]![omni]! += pState
            continue
          }
          for (const nv of compositions(r, N_FACES)) {
            const pInner = weightedMultinomialProb(nv, uniformWeights, N_FACES)
            const newSpec = keepSpec + nv[0]!
            let newMaxOther = keepOther + nv[1]!
            for (let e = 2; e < N_ELEM_FACES; e++) {
              if (nv[e]! > newMaxOther) newMaxOther = nv[e]!
            }
            const newOmni = omni + nv[OMNI_INDEX]!
            next[newSpec]![newMaxOther]![newOmni]! += pState * pInner
          }
        }
      }
    }
    dist = next
  }

  const out = new Map<number, number>()
  for (let cSpec = 0; cSpec <= diceCount; cSpec++) {
    for (let maxOther = 0; maxOther <= diceCount - cSpec; maxOther++) {
      for (let omni = 0; omni <= diceCount - cSpec - maxOther; omni++) {
        const pState = dist[cSpec]![maxOther]![omni]!
        if (pState <= 0) continue
        addProb(out, minTuningsState(cSpec, maxOther, omni), pState)
      }
    }
  }
  return out
}

export function calcDiceFeasibility(raw: CalcDiceFeasibilityInput): CalcDiceFeasibilityResult {
  const diceCount = raw.diceCount ?? 8
  const rerolls = raw.rerolls ?? 1
  const maxTunings = raw.maxTunings ?? 3
  const fixedOmni = raw.fixedOmni ?? 0

  if (!Number.isInteger(diceCount) || diceCount < 1 || diceCount > 12) {
    return { ok: false, tool: "calc_dice_feasibility", code: "invalid_input", detail: "diceCount must be an integer in 1..12" }
  }
  if (rerolls !== 0 && rerolls !== 1 && rerolls !== 2) {
    return { ok: false, tool: "calc_dice_feasibility", code: "invalid_input", detail: "rerolls must be 0, 1, or 2" }
  }
  if (!Number.isInteger(maxTunings) || maxTunings < 0 || maxTunings > 6) {
    return { ok: false, tool: "calc_dice_feasibility", code: "invalid_input", detail: "maxTunings must be an integer in 0..6" }
  }
  if (!Number.isInteger(fixedOmni) || fixedOmni < 0 || fixedOmni > 8) {
    return { ok: false, tool: "calc_dice_feasibility", code: "invalid_input", detail: "fixedOmni must be an integer in 0..8" }
  }
  if (!Array.isArray(raw.requirements) || raw.requirements.length === 0 || raw.requirements.length > 3) {
    return { ok: false, tool: "calc_dice_feasibility", code: "invalid_input", detail: "requirements must contain 1..3 entries" }
  }

  const specificMap = new Array<number>(N_ELEM_FACES).fill(0)
  const alignedCounts: number[] = []
  let unalignedCount = 0
  let totalRequired = 0

  for (let i = 0; i < raw.requirements.length; i++) {
    const req: DiceRequirementSpec = raw.requirements[i]!
    if (req === null || typeof req !== "object") {
      return { ok: false, tool: "calc_dice_feasibility", code: "invalid_input", detail: `requirements[${i}] must be an object` }
    }
    if (!Number.isInteger(req.count) || req.count < 1 || req.count > 12) {
      return { ok: false, tool: "calc_dice_feasibility", code: "invalid_input", detail: `requirements[${i}].count must be an integer in 1..12` }
    }
    totalRequired += req.count
    if (req.kind === "specific") {
      const idx = ELEM_TO_INDEX[req.element]
      if (idx === undefined) {
        return { ok: false, tool: "calc_dice_feasibility", code: "invalid_input", detail: `requirements[${i}].element is invalid` }
      }
      specificMap[idx]! += req.count
    } else if (req.kind === "aligned") {
      alignedCounts.push(req.count)
    } else if (req.kind === "unaligned") {
      unalignedCount += req.count
    } else {
      return { ok: false, tool: "calc_dice_feasibility", code: "invalid_input", detail: `requirements[${i}].kind must be specific, aligned, or unaligned` }
    }
  }

  if (diceCount + fixedOmni < totalRequired) {
    const tuningDist = Array.from({ length: maxTunings + 1 }, (_, m) => ({ maxTunings: m, probability: 0 }))
    return {
      ok: true,
      tool: "calc_dice_feasibility",
      modelVersion: "exact-dice-dp/1",
      diceCount,
      rerolls,
      fixedOmni,
      totalRequiredDice: totalRequired,
      pDirect: 0,
      pAfterReroll: 0,
      tuningDist,
      expectedTunings: null,
      rerollPolicyNote: "No reroll can satisfy a total cost larger than diceCount + fixedOmni; elemental tuning preserves total dice count.",
      basisNote: "Total required dice exceeds available diceCount + fixedOmni, so all probabilities are 0.",
    }
  }

  const specificList: Array<{ elemIdx: number; count: number }> = []
  for (let e = 0; e < N_ELEM_FACES; e++) {
    if (specificMap[e]! > 0) specificList.push({ elemIdx: e, count: specificMap[e]! })
  }

  const hasAligned = alignedCounts.length > 0
  let directMap: Map<number, number> | null = null
  let rerollMap: Map<number, number> | null = null
  let rerollPolicyNote = ""

  if (specificList.length === 0 && alignedCounts.length === 0) {
    // Pure unaligned cost (already verified diceCount + fixedOmni >= unalignedCount).
    directMap = new Map([[0, 1]])
    rerollMap = new Map([[0, 1]])
    rerollPolicyNote = "Pure unaligned cost: any rolled dice suffice when diceCount + fixedOmni >= cost."
  } else if (specificList.length === 1 && alignedCounts.length === 0) {
    const need = specificList[0]!.count
    directMap = singleSpecificTuningProbs(diceCount, 0, need, fixedOmni)
    rerollMap = rerolls === 0 ? directMap : singleSpecificTuningProbs(diceCount, rerolls, need, fixedOmni)
    rerollPolicyNote = "Keep all target-element and omni dice; reroll all non-matching dice."
  } else if (specificList.length === 0 && alignedCounts.length === 1) {
    const stateCount = binomialInt(diceCount + N_FACES - 1, N_FACES - 1)
    if (stateCount > V3_PROB_MAX_STATES) {
      return { ok: false, tool: "calc_dice_feasibility", code: "budget_exceeded", detail: `state count ${stateCount} > ${V3_PROB_MAX_STATES}` }
    }
    const need = alignedCounts[0]!
    directMap = singleAlignedTuningProbs(diceCount, 0, need, fixedOmni)
    rerollMap = rerolls === 0 ? directMap : singleAlignedTuningProbs(diceCount, rerolls, need, fixedOmni)
    rerollPolicyNote = "Greedy aligned policy: keep the single largest element group plus all omni dice; reroll the rest."
  } else if (alignedCounts.length === 0) {
    directMap = multiSpecificTuningProbs(diceCount, 0, specificList, fixedOmni)
    rerollMap = rerolls === 0 ? directMap : multiSpecificTuningProbs(diceCount, rerolls, specificList, fixedOmni)
    if (directMap === null || rerollMap === null) {
      return { ok: false, tool: "calc_dice_feasibility", code: "budget_exceeded", detail: "multi-element state space exceeded budget" }
    }
    rerollPolicyNote = "Keep up to required count of each needed element plus all omni dice; reroll excess and off-color dice."
  } else if (specificList.length === 1 && alignedCounts.length === 1) {
    const stateCount = binomialInt(diceCount + N_FACES - 1, N_FACES - 1)
    if (stateCount > V3_PROB_MAX_STATES) {
      return { ok: false, tool: "calc_dice_feasibility", code: "budget_exceeded", detail: `state count ${stateCount} > ${V3_PROB_MAX_STATES}` }
    }
    directMap = fullMixedTuningProbsDirect(diceCount, specificMap, alignedCounts, fixedOmni)
    rerollMap = rerolls === 0
      ? directMap
      : oneSpecificOneAlignedTuningProbs(diceCount, rerolls, specificList[0]!.elemIdx, specificList[0]!.count, alignedCounts[0]!, fixedOmni)
    rerollPolicyNote = "Keep required specific element, largest aligned candidate group, and all omni dice; reroll the rest."
  } else {
    if (rerolls > 0) {
      return {
        ok: false,
        tool: "calc_dice_feasibility",
        code: "budget_exceeded",
        detail: "rerolls > 0 with >= 2 specific elements plus aligned requirement exceeds exact DP budget; query aligned and specific separately or set rerolls=0",
      }
    }
    directMap = fullMixedTuningProbsDirect(diceCount, specificMap, alignedCounts, fixedOmni)
    rerollMap = directMap
    if (directMap === null) {
      return { ok: false, tool: "calc_dice_feasibility", code: "budget_exceeded", detail: "state space exceeded budget" }
    }
    rerollPolicyNote = "Zero rerolls evaluated by exact 8-face multinomial enumeration."
  }

  const directSummary = summarizeTunings(directMap!, maxTunings)
  const finalSummary = rerolls === 0 ? directSummary : summarizeTunings(rerollMap!, maxTunings)

  const basisParts: string[] = []
  if (hasAligned) {
    basisParts.push("aligned (same-color) chooses any matching element AFTER rolling (7-element union + omni), NOT pre-committed specific element.")
  } else if (specificList.length > 0) {
    basisParts.push("specific counts pre-committed element + omni (2/8 per die before reroll).")
  }
  if (unalignedCount > 0) {
    basisParts.push(`unaligned (${unalignedCount}) uses any remaining dice after elemental costs are covered.`)
  }
  basisParts.push("tuningDist assumes 1 hand card tuned per missing elemental die up to maxTunings.")

  return {
    ok: true,
    tool: "calc_dice_feasibility",
    modelVersion: "exact-dice-dp/1",
    diceCount,
    rerolls,
    fixedOmni,
    totalRequiredDice: totalRequired,
    pDirect: directSummary.pZero,
    pAfterReroll: finalSummary.pZero,
    tuningDist: finalSummary.tuningDist,
    expectedTunings: finalSummary.expectedTunings,
    rerollPolicyNote,
    basisNote: basisParts.join(" "),
  }
}

// ── 2. calc_draw_feasibility ──────────────────────────────────────────────

export interface DrawGroupSpec {
  readonly name: string
  readonly defIds: readonly number[]
  readonly need: number
}

export interface CalcDrawFeasibilityInput {
  readonly groups: readonly DrawGroupSpec[]
  readonly combine?: "allOf" | "anyOf"
  readonly openingDraw?: number
  readonly mulligan?: boolean
  readonly extraDraws?: number
  readonly poolExcludeDefIds?: readonly number[]
}

export interface DrawGroupMarginal {
  readonly name: string
  readonly copiesInDeck: number
  readonly need: number
  readonly pBeforeMulligan: number
  readonly pFinal: number
}

export interface DrawFailureBreakdownEntry {
  readonly name: string
  readonly missProb: number
  readonly shareOfTotalFailure: number
  readonly soleBottleneckProb: number
}

export type CalcDrawFeasibilityResult =
  | {
      readonly ok: true
      readonly tool: "calc_draw_feasibility"
      readonly modelVersion: "exact-draw-mulligan/1"
      readonly deckSize: number
      readonly openingDraw: number
      readonly autoOpeningDefIds: readonly number[]
      readonly mulligan: boolean
      readonly extraDraws: number
      readonly combine: "allOf" | "anyOf"
      readonly pBeforeMulligan: number
      readonly pAfterMulligan: number
      readonly pFinal: number
      readonly marginals: readonly DrawGroupMarginal[]
      readonly failureBreakdown: readonly DrawFailureBreakdownEntry[]
      readonly mulliganPolicyNote: string
    }
  | {
      readonly ok: false
      readonly tool: "calc_draw_feasibility"
      readonly code: "invalid_input" | "budget_exceeded"
      readonly detail: string
    }

/** Returns card defIds (with multiplicity) that auto-enter the opening hand (engine `legend` tag sorted to top of initialPile). */
export function autoOpeningDefIdsOfDeck(
  deckCards: ReadonlyMap<number, number>,
  gameVersion?: Version | string,
): number[] {
  const entities = getData(gameVersion as Version | undefined).entities
  const auto: number[] = []
  for (const [defId, count] of deckCards) {
    if (count <= 0) continue
    const def = entities.get(defId)
    if (def?.tags.includes("legend")) {
      for (let i = 0; i < count; i++) auto.push(defId)
    }
  }
  return auto
}

export function deckCountsFromCode(deckCode: string): ReadonlyMap<number, number> {
  const decoded = staticDecode(deckCode)
  const counts = new Map<number, number>()
  for (const id of decoded.cards) {
    counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  return counts
}

function enumerateTupleHypergeom(
  pop: number,
  groupCounts: readonly number[],
  drawCount: number,
): Map<string, { readonly vec: number[]; readonly prob: number }> {
  const g = groupCounts.length
  const totalTagged = groupCounts.reduce((a, b) => a + b, 0)
  const nonTagged = pop - totalTagged
  const denom = binomial(pop, drawCount)
  const result = new Map<string, { readonly vec: number[]; readonly prob: number }>()
  const cur = new Array<number>(g).fill(0)

  const walk = (idx: number, drawnSoFar: number, prodWays: number): void => {
    if (idx === g) {
      const rest = drawCount - drawnSoFar
      if (rest < 0 || rest > nonTagged) return
      const ways = prodWays * binomial(nonTagged, rest)
      if (ways <= 0) return
      result.set(cur.join(","), { vec: [...cur], prob: ways / denom })
      return
    }
    const maxTake = Math.min(groupCounts[idx]!, drawCount - drawnSoFar)
    for (let x = 0; x <= maxTake; x++) {
      cur[idx] = x
      walk(idx + 1, drawnSoFar + x, prodWays * binomial(groupCounts[idx]!, x))
    }
  }
  walk(0, 0, 1)
  return result
}

/**
 * Exact distribution of skipped twin copies remaining in pile when T non-target cards are
 * drawn into the opening hand and tossed in switchHands (packages/core/src/mutator.ts:1318-1332).
 */
function skippedTwinDistribution(
  nonTargetMults: readonly number[],
  tossCount: number,
): Map<number, number> {
  const totalNonTarget = nonTargetMults.reduce((a, b) => a + b, 0)
  const denom = binomial(totalNonTarget, tossCount)
  // dp[t][s] = combinatorial ways
  let dp = Array.from({ length: tossCount + 1 }, () => new Array<number>(totalNonTarget + 1).fill(0))
  dp[0]![0] = 1

  for (const c of nonTargetMults) {
    const next = Array.from({ length: tossCount + 1 }, () => new Array<number>(totalNonTarget + 1).fill(0))
    for (let t = 0; t <= tossCount; t++) {
      for (let s = 0; s <= totalNonTarget; s++) {
        const w = dp[t]![s]!
        if (w === 0) continue
        const maxTake = Math.min(c, tossCount - t)
        for (let u = 0; u <= maxTake; u++) {
          const addedSkipped = u > 0 && u < c ? c - u : 0
          next[t + u]![s + addedSkipped]! += w * binomial(c, u)
        }
      }
    }
    dp = next
  }

  const dist = new Map<number, number>()
  for (let s = 0; s <= totalNonTarget; s++) {
    const w = dp[tossCount]![s]!
    if (w > 0 && denom > 0) dist.set(s, w / denom)
  }
  return dist
}

export function calcDrawFeasibility(
  raw: CalcDrawFeasibilityInput,
  deckCards: ReadonlyMap<number, number>,
  opts?: { readonly gameVersion?: Version | string; readonly autoOpeningDefIds?: readonly number[] },
): CalcDrawFeasibilityResult {
  const combine = raw.combine ?? "allOf"
  const openingDraw = raw.openingDraw ?? 5
  const mulligan = raw.mulligan ?? true
  const extraDraws = raw.extraDraws ?? 0

  if (combine !== "allOf" && combine !== "anyOf") {
    return { ok: false, tool: "calc_draw_feasibility", code: "invalid_input", detail: "combine must be allOf or anyOf" }
  }
  if (!Number.isInteger(openingDraw) || openingDraw < 1 || openingDraw > 10) {
    return { ok: false, tool: "calc_draw_feasibility", code: "invalid_input", detail: "openingDraw must be an integer in 1..10" }
  }
  if (!Number.isInteger(extraDraws) || extraDraws < 0 || extraDraws > 6) {
    return { ok: false, tool: "calc_draw_feasibility", code: "invalid_input", detail: "extraDraws must be an integer in 0..6" }
  }
  if (!Array.isArray(raw.groups) || raw.groups.length === 0 || raw.groups.length > 3) {
    return { ok: false, tool: "calc_draw_feasibility", code: "invalid_input", detail: "groups must contain 1..3 entries" }
  }

  // Apply pool exclusions (e.g., auto-placed opening cards).
  const adjustedDeck = new Map<number, number>(deckCards)
  if (raw.poolExcludeDefIds !== undefined) {
    if (!Array.isArray(raw.poolExcludeDefIds)) {
      return { ok: false, tool: "calc_draw_feasibility", code: "invalid_input", detail: "poolExcludeDefIds must be an array" }
    }
    for (const id of raw.poolExcludeDefIds) {
      if (!Number.isInteger(id) || id <= 0) {
        return { ok: false, tool: "calc_draw_feasibility", code: "invalid_input", detail: "poolExcludeDefIds entries must be positive integers" }
      }
      const cur = adjustedDeck.get(id) ?? 0
      if (cur <= 0) {
        return { ok: false, tool: "calc_draw_feasibility", code: "invalid_input", detail: `poolExcludeDefIds defId ${id} is not available in deck` }
      }
      if (cur === 1) adjustedDeck.delete(id)
      else adjustedDeck.set(id, cur - 1)
    }
  }

  let deckSize = 0
  for (const c of adjustedDeck.values()) deckSize += c
  if (openingDraw + extraDraws > deckSize) {
    return { ok: false, tool: "calc_draw_feasibility", code: "invalid_input", detail: `openingDraw + extraDraws (${openingDraw + extraDraws}) exceeds adjusted deckSize (${deckSize})` }
  }

  const seenGroupDefIds = new Set<number>()
  const defIdToGroup = new Map<number, number>()
  const seenNames = new Set<string>()
  const groupCopies: number[] = []
  const groupNeeds: number[] = []
  const groupNames: string[] = []

  for (let i = 0; i < raw.groups.length; i++) {
    const g = raw.groups[i]!
    if (g === null || typeof g !== "object") {
      return { ok: false, tool: "calc_draw_feasibility", code: "invalid_input", detail: `groups[${i}] must be an object` }
    }
    if (typeof g.name !== "string" || g.name.trim() === "" || seenNames.has(g.name.trim())) {
      return { ok: false, tool: "calc_draw_feasibility", code: "invalid_input", detail: `groups[${i}].name must be a unique non-empty string` }
    }
    seenNames.add(g.name.trim())
    if (!Array.isArray(g.defIds) || g.defIds.length === 0) {
      return { ok: false, tool: "calc_draw_feasibility", code: "invalid_input", detail: `groups[${i}].defIds must be a non-empty array` }
    }
    if (!Number.isInteger(g.need) || g.need < 1) {
      return { ok: false, tool: "calc_draw_feasibility", code: "invalid_input", detail: `groups[${i}].need must be a positive integer` }
    }
    let copies = 0
    for (const id of g.defIds) {
      if (!Number.isInteger(id) || id <= 0) {
        return { ok: false, tool: "calc_draw_feasibility", code: "invalid_input", detail: `groups[${i}].defIds must contain positive integer card defIds` }
      }
      if (!deckCards.has(id)) {
        return { ok: false, tool: "calc_draw_feasibility", code: "invalid_input", detail: `card defId ${id} is not in own deck` }
      }
      if (seenGroupDefIds.has(id)) {
        return { ok: false, tool: "calc_draw_feasibility", code: "invalid_input", detail: `card defId ${id} appears in multiple groups (groups must be disjoint)` }
      }
      seenGroupDefIds.add(id)
      defIdToGroup.set(id, i)
      copies += adjustedDeck.get(id) ?? 0
    }
    groupNames.push(g.name.trim())
    groupCopies.push(copies)
    groupNeeds.push(g.need)
  }

  // Account for auto-opening ("legend") cards that core sorts to top of initialPile before initial draw.
  const rawAutoList = opts?.autoOpeningDefIds !== undefined
    ? [...opts.autoOpeningDefIds]
    : autoOpeningDefIdsOfDeck(adjustedDeck, opts?.gameVersion)
  const guaranteedCards: number[] = []
  const guaranteedCounts = new Map<number, number>()
  const guaranteedVec = new Array<number>(raw.groups.length).fill(0)
  for (const id of rawAutoList) {
    if (guaranteedCards.length >= openingDraw) break
    const avail = (adjustedDeck.get(id) ?? 0) - (guaranteedCounts.get(id) ?? 0)
    if (avail <= 0) continue
    guaranteedCards.push(id)
    guaranteedCounts.set(id, (guaranteedCounts.get(id) ?? 0) + 1)
    const gi = defIdToGroup.get(id)
    if (gi !== undefined) guaranteedVec[gi] = guaranteedVec[gi]! + 1
  }
  const guaranteedTargetTotal = guaranteedVec.reduce((a, b) => a + b, 0)
  const guaranteedNonTargetCount = guaranteedCards.length - guaranteedTargetTotal
  const randomPoolSize = deckSize - guaranteedCards.length
  const randomOpeningDraw = openingDraw - guaranteedCards.length
  const randomGroupCopies = groupCopies.map((c, i) => Math.max(0, c - guaranteedVec[i]!))

  const nonTargetMults: number[] = []
  for (const [id, c] of adjustedDeck) {
    if (seenGroupDefIds.has(id)) continue
    const rem = c - (guaranteedCounts.get(id) ?? 0)
    if (rem > 0) nonTargetMults.push(rem)
  }

  // Stage 1: Opening draw (L auto-opening cards guaranteed + randomOpeningDraw from non-auto pool).
  const rawOpeningDist = enumerateTupleHypergeom(randomPoolSize, randomGroupCopies, randomOpeningDraw)
  if (rawOpeningDist.size > V3_PROB_MAX_STATES) {
    return { ok: false, tool: "calc_draw_feasibility", code: "budget_exceeded", detail: "opening state space exceeded budget" }
  }
  const openingDist = new Map<string, { readonly vec: number[]; prob: number }>()
  for (const entry of rawOpeningDist.values()) {
    const shifted = entry.vec.map((v, i) => v + guaranteedVec[i]!)
    const key = shifted.join(",")
    const prev = openingDist.get(key)
    if (prev === undefined) openingDist.set(key, { vec: shifted, prob: entry.prob })
    else prev.prob += entry.prob
  }

  // Stage 2: Mulligan (keep all drawn target-group cards, toss all non-target cards).
  let postMulliganDist: Map<string, { readonly vec: number[]; prob: number }>
  if (!mulligan) {
    postMulliganDist = new Map()
    for (const [k, v] of openingDist) postMulliganDist.set(k, { vec: v.vec, prob: v.prob })
  } else {
    postMulliganDist = new Map()
    const twinDistCache = new Map<number, Map<number, number>>()
    for (const { vec: x, prob: pOpen } of openingDist.values()) {
      const keptTotal = x.reduce((a, b) => a + b, 0)
      const tossCount = openingDraw - keptTotal
      if (tossCount === 0) {
        const k = x.join(",")
        const prev = postMulliganDist.get(k)
        if (prev === undefined) postMulliganDist.set(k, { vec: [...x], prob: pOpen })
        else prev.prob += pOpen
        continue
      }
      const randomTossedNonTarget = Math.max(0, tossCount - guaranteedNonTargetCount)
      let twinDist: Map<number, number>
      if (randomTossedNonTarget === 0) {
        twinDist = new Map([[0, 1]])
      } else {
        const cached = twinDistCache.get(randomTossedNonTarget)
        if (cached !== undefined) {
          twinDist = cached
        } else {
          twinDist = skippedTwinDistribution(nonTargetMults, randomTossedNonTarget)
          twinDistCache.set(randomTossedNonTarget, twinDist)
        }
      }
      const remGroupCopies = groupCopies.map((c, i) => c - x[i]!)
      const pileAfterOpen = deckSize - openingDraw
      for (const [skipped, pSkipped] of twinDist) {
        // Eligible replacement pool excludes the tossCount tossed cards and their skipped twins in pile.
        const eligiblePool = pileAfterOpen - skipped >= tossCount ? pileAfterOpen - skipped : pileAfterOpen
        const drawDist = enumerateTupleHypergeom(eligiblePool, remGroupCopies, tossCount)
        for (const { vec: z, prob: pDraw } of drawDist.values()) {
          const y = x.map((xi, i) => xi + z[i]!)
          const k = y.join(",")
          const pJoint = pOpen * pSkipped * pDraw
          const prev = postMulliganDist.get(k)
          if (prev === undefined) postMulliganDist.set(k, { vec: y, prob: pJoint })
          else prev.prob += pJoint
        }
      }
    }
  }

  // Stage 3: Extra draws from remaining pile (size deckSize - openingDraw).
  let finalDist: Map<string, { readonly vec: number[]; prob: number }>
  if (extraDraws === 0) {
    finalDist = postMulliganDist
  } else {
    finalDist = new Map()
    const remPileSize = deckSize - openingDraw
    for (const { vec: y, prob: pMull } of postMulliganDist.values()) {
      const remGroupCopies = groupCopies.map((c, i) => c - y[i]!)
      const extraDist = enumerateTupleHypergeom(remPileSize, remGroupCopies, extraDraws)
      for (const { vec: w, prob: pExtra } of extraDist.values()) {
        const z = y.map((yi, i) => yi + w[i]!)
        const k = z.join(",")
        const prev = finalDist.get(k)
        if (prev === undefined) finalDist.set(k, { vec: z, prob: pMull * pExtra })
        else prev.prob += pMull * pExtra
      }
    }
  }

  const evalSuccess = (vec: readonly number[]): boolean => {
    if (combine === "allOf") return vec.every((v, i) => v >= groupNeeds[i]!)
    return vec.some((v, i) => v >= groupNeeds[i]!)
  }

  const evalProb = (dist: ReadonlyMap<string, { readonly vec: number[]; readonly prob: number }>): number => {
    let sum = 0
    for (const entry of dist.values()) {
      if (evalSuccess(entry.vec)) sum += entry.prob
    }
    return sum
  }

  const pBeforeMulligan = roundProb(evalProb(openingDist))
  const pAfterMulligan = roundProb(evalProb(postMulliganDist))
  const pFinalRaw = evalProb(finalDist)
  const pFinal = roundProb(pFinalRaw)

  const marginals: DrawGroupMarginal[] = groupNames.map((name, i) => {
    let pOpenG = 0
    for (const entry of openingDist.values()) {
      if (entry.vec[i]! >= groupNeeds[i]!) pOpenG += entry.prob
    }
    let pFinalG = 0
    for (const entry of finalDist.values()) {
      if (entry.vec[i]! >= groupNeeds[i]!) pFinalG += entry.prob
    }
    return {
      name,
      copiesInDeck: groupCopies[i]!,
      need: groupNeeds[i]!,
      pBeforeMulligan: roundProb(pOpenG),
      pFinal: roundProb(pFinalG),
    }
  })

  const totalFailure = 1 - pFinalRaw
  const failureBreakdown: DrawFailureBreakdownEntry[] = combine === "allOf"
    ? groupNames.map((name, i) => {
        const missProb = 1 - marginals[i]!.pFinal
        let sole = 0
        for (const entry of finalDist.values()) {
          const missedThis = entry.vec[i]! < groupNeeds[i]!
          const missedOthers = entry.vec.some((v, j) => j !== i && v < groupNeeds[j]!)
          if (missedThis && !missedOthers) sole += entry.prob
        }
        return {
          name,
          missProb: roundProb(missProb),
          shareOfTotalFailure: totalFailure > 1e-12 ? roundMetric(missProb / totalFailure) : 0,
          soleBottleneckProb: roundProb(sole),
        }
      })
    : []

  const basePolicyNote = mulligan
    ? "Keeps all drawn target-group copies and tosses all non-target cards, modeling core switchHands same-name top-of-pile skipping."
    : "No mulligan modeled; opening hand only."
  const autoNote = guaranteedCards.length > 0
    ? ` Auto-opening legend card(s) [${guaranteedCards.join(",")}] start on top of pile, leaving ${randomOpeningDraw}/${openingDraw} random opening draws from ${randomPoolSize} cards.`
    : ""

  return {
    ok: true,
    tool: "calc_draw_feasibility",
    modelVersion: "exact-draw-mulligan/1",
    deckSize,
    openingDraw,
    autoOpeningDefIds: guaranteedCards,
    mulligan,
    extraDraws,
    combine,
    pBeforeMulligan,
    pAfterMulligan,
    pFinal,
    marginals,
    failureBreakdown,
    mulliganPolicyNote: `${basePolicyNote}${autoNote}`,
  }
}

// ── 3. calc_opp_hold_prob ─────────────────────────────────────────────────

export type OppHoldTargetSpec =
  | { readonly kind: "card"; readonly defId: number }
  | { readonly kind: "bucket"; readonly bucket: V3ProbResponseBucket }

export interface OppHoldScenarioSpec {
  readonly label?: string
  readonly unseen: number
  readonly oppHand: number
  readonly revealedCopies?: number
}

export interface CalcOppHoldProbInput {
  readonly targets: readonly OppHoldTargetSpec[]
  readonly scenarios?: readonly OppHoldScenarioSpec[]
  readonly opponentId?: string
  readonly deckCode?: string
}

export interface OppHoldScenarioReading {
  readonly label: string
  readonly unseen: number
  readonly oppHand: number
  readonly revealedCopies: number
  readonly remainingCopies: number
  readonly holdP: number
  readonly runtimeFieldP: number
  readonly anyMemberP?: number
}

export interface OppHoldTargetReading {
  readonly kind: "card" | "bucket"
  readonly id: string
  readonly deckCopies: number
  readonly memberDefIds?: readonly number[]
  readonly trueZero: boolean
  readonly scenarios: readonly OppHoldScenarioReading[]
}

export type CalcOppHoldProbResult =
  | {
      readonly ok: true
      readonly tool: "calc_opp_hold_prob"
      readonly modelVersion: "exact-hypergeom-opp/1"
      readonly targets: readonly OppHoldTargetReading[]
      readonly basisNote: string
    }
  | {
      readonly ok: false
      readonly tool: "calc_opp_hold_prob"
      readonly code: "invalid_input" | "unavailable_input"
      readonly detail: string
    }

const DEFAULT_OPP_SCENARIOS: readonly Required<OppHoldScenarioSpec>[] = [
  { label: "r1_open", unseen: 30, oppHand: 5, revealedCopies: 0 },
  { label: "r2_mid", unseen: 22, oppHand: 6, revealedCopies: 0 },
  { label: "r3_late", unseen: 16, oppHand: 5, revealedCopies: 1 },
]

export function calcOppHoldProb(
  raw: CalcOppHoldProbInput,
  opponentDeckCards: ReadonlyMap<number, number> | null,
  deps?: { readonly keyResponse?: KeyResponseCardDefinitionIds },
): CalcOppHoldProbResult {
  if (opponentDeckCards === null) {
    return {
      ok: false,
      tool: "calc_opp_hold_prob",
      code: "unavailable_input",
      detail: "opponent deck list is unknown (unknown_deck); cannot estimate hidden hand probabilities",
    }
  }
  if (!Array.isArray(raw.targets) || raw.targets.length === 0 || raw.targets.length > 6) {
    return { ok: false, tool: "calc_opp_hold_prob", code: "invalid_input", detail: "targets must contain 1..6 entries" }
  }

  const rawScenarios = raw.scenarios ?? DEFAULT_OPP_SCENARIOS
  if (!Array.isArray(rawScenarios) || rawScenarios.length === 0 || rawScenarios.length > 4) {
    return { ok: false, tool: "calc_opp_hold_prob", code: "invalid_input", detail: "scenarios must contain 1..4 entries" }
  }

  const scenarios: Array<Required<OppHoldScenarioSpec>> = []
  for (let i = 0; i < rawScenarios.length; i++) {
    const sc = rawScenarios[i]!
    if (sc === null || typeof sc !== "object") {
      return { ok: false, tool: "calc_opp_hold_prob", code: "invalid_input", detail: `scenarios[${i}] must be an object` }
    }
    if (!Number.isInteger(sc.unseen) || sc.unseen < 1 || sc.unseen > 30) {
      return { ok: false, tool: "calc_opp_hold_prob", code: "invalid_input", detail: `scenarios[${i}].unseen must be an integer in 1..30` }
    }
    if (!Number.isInteger(sc.oppHand) || sc.oppHand < 0 || sc.oppHand > 10) {
      return { ok: false, tool: "calc_opp_hold_prob", code: "invalid_input", detail: `scenarios[${i}].oppHand must be an integer in 0..10` }
    }
    const revealed = sc.revealedCopies ?? 0
    if (!Number.isInteger(revealed) || revealed < 0 || revealed > 30) {
      return { ok: false, tool: "calc_opp_hold_prob", code: "invalid_input", detail: `scenarios[${i}].revealedCopies must be an integer in 0..30` }
    }
    const label = typeof sc.label === "string" && sc.label.trim() !== "" ? sc.label.trim() : `s${i + 1}`
    scenarios.push({ label, unseen: sc.unseen, oppHand: sc.oppHand, revealedCopies: revealed })
  }

  const keyResponse = deps?.keyResponse ?? buildKeyResponseCardDefinitionIds()
  const bucketCards = (bucket: V3ProbResponseBucket): readonly number[] => {
    if (bucket === "heal") return keyResponse.healCards
    if (bucket === "diceFix") return keyResponse.diceFixCards
    if (bucket === "swap") return keyResponse.swapCards
    return keyResponse.burstEnableCards
  }

  const readings: OppHoldTargetReading[] = []
  for (let i = 0; i < raw.targets.length; i++) {
    const t = raw.targets[i]!
    if (t === null || typeof t !== "object") {
      return { ok: false, tool: "calc_opp_hold_prob", code: "invalid_input", detail: `targets[${i}] must be an object` }
    }
    if (t.kind === "card") {
      if (!Number.isInteger(t.defId) || t.defId <= 0) {
        return { ok: false, tool: "calc_opp_hold_prob", code: "invalid_input", detail: `targets[${i}].defId must be a positive integer` }
      }
      const deckCopies = opponentDeckCards.get(t.defId) ?? 0
      const trueZero = deckCopies === 0
      const scReadings: OppHoldScenarioReading[] = scenarios.map((sc) => {
        const rem = Math.max(0, deckCopies - sc.revealedCopies)
        const p = rem === 0 ? 0 : probHoldAtLeastOne(sc.unseen, sc.oppHand, rem)
        return {
          label: sc.label,
          unseen: sc.unseen,
          oppHand: sc.oppHand,
          revealedCopies: sc.revealedCopies,
          remainingCopies: rem,
          holdP: roundProb(p),
          runtimeFieldP: Math.round(p * 1000) / 1000,
        }
      })
      readings.push({
        kind: "card",
        id: String(t.defId),
        deckCopies,
        trueZero,
        scenarios: scReadings,
      })
    } else if (t.kind === "bucket") {
      if (!(V3_PROB_RESPONSE_BUCKETS as readonly string[]).includes(t.bucket)) {
        return { ok: false, tool: "calc_opp_hold_prob", code: "invalid_input", detail: `targets[${i}].bucket must be heal, diceFix, swap, or burst` }
      }
      const members = bucketCards(t.bucket).filter((id) => (opponentDeckCards.get(id) ?? 0) > 0)
      let deckCopies = 0
      for (const id of members) deckCopies += opponentDeckCards.get(id) ?? 0
      const trueZero = deckCopies === 0
      const scReadings: OppHoldScenarioReading[] = scenarios.map((sc) => {
        // Runtime opp.estimate.response.<bucket> computes max over member cards (opp-estimate.ts:103-112).
        const remSum = Math.max(0, deckCopies - sc.revealedCopies)
        let bestSingle = 0
        for (const id of members) {
          const copies = Math.min(opponentDeckCards.get(id) ?? 0, remSum)
          const p = copies > 0 ? probHoldAtLeastOne(sc.unseen, sc.oppHand, copies) : 0
          if (p > bestSingle) bestSingle = p
        }
        const unionP = remSum === 0 ? 0 : probHoldAtLeastOne(sc.unseen, sc.oppHand, remSum)
        return {
          label: sc.label,
          unseen: sc.unseen,
          oppHand: sc.oppHand,
          revealedCopies: sc.revealedCopies,
          remainingCopies: remSum,
          holdP: roundProb(bestSingle),
          runtimeFieldP: Math.round(bestSingle * 1000) / 1000,
          anyMemberP: roundProb(unionP),
        }
      })
      readings.push({
        kind: "bucket",
        id: t.bucket,
        deckCopies,
        memberDefIds: members,
        trueZero,
        scenarios: scReadings,
      })
    } else {
      return { ok: false, tool: "calc_opp_hold_prob", code: "invalid_input", detail: `targets[${i}].kind must be card or bucket` }
    }
  }

  return {
    ok: true,
    tool: "calc_opp_hold_prob",
    modelVersion: "exact-hypergeom-opp/1",
    targets: readings,
    basisNote: "Exact hypergeometric P(hold >= 1) from known opponent deck list; bucket runtimeFieldP matches opp.estimate.response.* (max over member cards) while anyMemberP gives union probability.",
  }
}
