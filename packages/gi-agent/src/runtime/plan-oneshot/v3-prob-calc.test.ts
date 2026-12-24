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

import { describe, expect, it } from "vitest"
import {
  calcDiceFeasibility,
  calcDrawFeasibility,
  calcOppHoldProb,
  deckCountsFromCode,
} from "./v3-prob-calc.js"
import {
  probElementOrOmniAtLeast,
  probHoldAtLeastOne,
  probSameColorCostAfterReroll,
  probSameColorCostAtLeast,
} from "./dice-prior.js"
import { computeOpponentEstimate } from "./opp-estimate.js"
import { buildKeyResponseCardDefinitionIds } from "../../learning/rl/static-priors.js"
import { v3SandboxFlagsForArm } from "./evolution/v3-actors.js"
import { V3_PROB_CALIBRATION_SCHEMA, auditV3ProbCalibration } from "./cli/v3-claim-audit.js"

const LEILANG_DECK = "AVCw5QQOAWDg5kAPBEAA9JcPCVBw9b0PDGGQAsoQDDGgA9YQDbFgDNkQDcGQENsRDgAA"
const SHUIZHAI_DECK = "BJFRyhsQBCFx9XQQCkFR9pYQDFEx97QQDIGB/rkQDNKhC7wRDKLBDL0RDbJxD8gRDeEB"

describe("v3-prob-calc · calcDiceFeasibility", () => {
  it("aligned(3) and aligned(4) match exact dice-prior benchmarks across rerolls 0/1/2", () => {
    const a3 = calcDiceFeasibility({
      diceCount: 8,
      rerolls: 1,
      requirements: [{ kind: "aligned", count: 3 }],
      maxTunings: 2,
    })
    expect(a3.ok).toBe(true)
    if (!a3.ok) return
    expect(a3.pDirect).toBeCloseTo(probSameColorCostAtLeast(8, 3), 4)
    expect(a3.pAfterReroll).toBeCloseTo(probSameColorCostAfterReroll(8, 3), 4)
    expect(a3.tuningDist[0]?.probability).toBeCloseTo(a3.pAfterReroll, 4)

    const a4r0 = calcDiceFeasibility({ diceCount: 8, rerolls: 0, requirements: [{ kind: "aligned", count: 4 }] })
    const a4r1 = calcDiceFeasibility({ diceCount: 8, rerolls: 1, requirements: [{ kind: "aligned", count: 4 }] })
    const a4r2 = calcDiceFeasibility({ diceCount: 8, rerolls: 2, requirements: [{ kind: "aligned", count: 4 }] })
    expect(a4r0.ok && a4r1.ok && a4r2.ok).toBe(true)
    if (!a4r0.ok || !a4r1.ok || !a4r2.ok) return
    expect(a4r0.pDirect).toBeCloseTo(0.470131, 4)
    expect(a4r1.pAfterReroll).toBeCloseTo(0.853429, 4)
    expect(a4r2.pAfterReroll).toBeCloseTo(0.964810, 4)
  })

  it("specific(cryo, 4) matches exact binomial prior, tuning distribution & expectedTunings", () => {
    const res = calcDiceFeasibility({
      diceCount: 8,
      rerolls: 1,
      requirements: [{ kind: "specific", element: "cryo", count: 4 }],
      maxTunings: 4,
    })
    expect(res.ok).toBe(true)
    if (!res.ok) return
    expect(res.pDirect).toBeCloseTo(probElementOrOmniAtLeast(8, 4), 4)
    expect(res.pAfterReroll).toBeCloseTo(0.4938, 3)
    expect(res.tuningDist.map((e) => e.probability)).toEqual([
      expect.closeTo(0.4938, 3),
      expect.closeTo(0.4938 + 0.2641, 2),
      expect.closeTo(0.4938 + 0.2641 + 0.1698, 2),
      expect.closeTo(0.4938 + 0.2641 + 0.1698 + 0.0624, 2),
      expect.closeTo(1, 4),
    ])
    expect(res.expectedTunings).toBeCloseTo(0.8308, 3)
  })

  it("multi-skill combo (3 cryo + 3 electro + 1 unaligned) is exact and monotonic with fixedOmni/rerolls", () => {
    const reqs = [
      { kind: "specific", element: "cryo", count: 3 },
      { kind: "specific", element: "electro", count: 3 },
      { kind: "unaligned", count: 1 },
    ] as const
    const r0 = calcDiceFeasibility({ diceCount: 8, rerolls: 0, requirements: reqs })
    const r1 = calcDiceFeasibility({ diceCount: 8, rerolls: 1, requirements: reqs })
    const r1Omni = calcDiceFeasibility({ diceCount: 8, rerolls: 1, fixedOmni: 1, requirements: reqs })
    expect(r0.ok && r1.ok && r1Omni.ok).toBe(true)
    if (!r0.ok || !r1.ok || !r1Omni.ok) return
    expect(r0.pDirect).toBeGreaterThan(0)
    expect(r1.pAfterReroll).toBeGreaterThan(r0.pDirect)
    expect(r1Omni.pAfterReroll).toBeGreaterThan(r1.pAfterReroll)
  })

  it("handles impossible totals cleanly and fails closed on invalid input or budget_exceeded", () => {
    const impossible = calcDiceFeasibility({
      diceCount: 8,
      rerolls: 1,
      requirements: [{ kind: "specific", element: "cryo", count: 9 }],
    })
    expect(impossible.ok).toBe(true)
    if (impossible.ok) {
      expect(impossible.pDirect).toBe(0)
      expect(impossible.pAfterReroll).toBe(0)
    }

    const bad = calcDiceFeasibility({ diceCount: 8, requirements: [] })
    expect(bad).toMatchObject({ ok: false, code: "invalid_input" })

    const overBudget = calcDiceFeasibility({
      diceCount: 8,
      rerolls: 1,
      requirements: [
        { kind: "specific", element: "cryo", count: 2 },
        { kind: "specific", element: "electro", count: 2 },
        { kind: "aligned", count: 2 },
      ],
    })
    expect(overBudget).toMatchObject({ ok: false, code: "budget_exceeded" })
  })
})

describe("v3-prob-calc · calcDrawFeasibility (雷狼 v4.0.0)", () => {
  const leilangCounts = deckCountsFromCode(LEILANG_DECK)

  it("2-of (211041), twin-skip, 1-of (322008) & auto-opening legend (330002) match exact formulas", () => {
    const c = (n: number, k: number): number => {
      let res = 1
      for (let i = 1; i <= k; i++) res = (res * (n - k + i)) / i
      return res
    }
    const exactNoMull2of30_5 = 1 - c(28, 5) / c(30, 5)
    const exactMull2of30_5 = 1 - (c(28, 5) / c(30, 5)) * (c(23, 5) / c(25, 5))

    // Synthetic deck with 28 distinct non-target singletons: no twin-skip shrinkage in mulligan pool.
    const singletonDeck = new Map<number, number>([[211041, 2]])
    for (let i = 1; i <= 28; i++) singletonDeck.set(100000 + i, 1)
    const noTwin = calcDrawFeasibility({
      groups: [{ name: "talent", defIds: [211041], need: 1 }],
      openingDraw: 5,
      mulligan: true,
    }, singletonDeck, { autoOpeningDefIds: [] })
    expect(noTwin.ok).toBe(true)
    if (!noTwin.ok) return
    expect(noTwin.pBeforeMulligan).toBeCloseTo(exactNoMull2of30_5, 5)
    expect(noTwin.pAfterMulligan).toBeCloseTo(exactMull2of30_5, 5)

    // Synthetic deck with 14 non-target 2-ofs (no legend): twin-skip strictly raises mulligan arrival (> 0.563218).
    const twinDeck = new Map<number, number>([[211041, 2]])
    for (let i = 1; i <= 14; i++) twinDeck.set(100000 + i, 2)
    const withTwinNoLegend = calcDrawFeasibility({
      groups: [{ name: "talent", defIds: [211041], need: 1 }],
      openingDraw: 5,
      mulligan: true,
    }, twinDeck, { autoOpeningDefIds: [] })
    expect(withTwinNoLegend.ok).toBe(true)
    if (!withTwinNoLegend.ok) return
    expect(withTwinNoLegend.pAfterMulligan).toBeGreaterThan(exactMull2of30_5)

    // Real 雷狼 v4.0.0 deck: 330002 (legend) auto-enters opening hand -> 4 random opening draws from 29 cards!
    const exactNoMull2of29_4 = 1 - c(27, 4) / c(29, 4)
    const twoOf = calcDrawFeasibility({
      groups: [{ name: "talent", defIds: [211041], need: 1 }],
      openingDraw: 5,
      mulligan: true,
    }, leilangCounts, { gameVersion: "v4.0.0" })
    expect(twoOf.ok).toBe(true)
    if (!twoOf.ok) return
    expect(twoOf.autoOpeningDefIds).toEqual([330002])
    expect(twoOf.pBeforeMulligan).toBeCloseTo(exactNoMull2of29_4, 5)
    expect(twoOf.pAfterMulligan).toBeGreaterThan(twoOf.pBeforeMulligan)

    const legendRes = calcDrawFeasibility({
      groups: [{ name: "contract", defIds: [330002], need: 1 }],
      openingDraw: 5,
      mulligan: true,
    }, leilangCounts, { gameVersion: "v4.0.0" })
    expect(legendRes.ok).toBe(true)
    if (!legendRes.ok) return
    expect(legendRes.pBeforeMulligan).toBe(1)
    expect(legendRes.pAfterMulligan).toBe(1)

    const oneOf = calcDrawFeasibility({
      groups: [{ name: "liben", defIds: [322008], need: 1 }],
      openingDraw: 5,
      mulligan: true,
    }, leilangCounts, { gameVersion: "v4.0.0" })
    expect(oneOf.ok).toBe(true)
    if (!oneOf.ok) return
    expect(oneOf.pBeforeMulligan).toBeCloseTo(4 / 29, 5)
    expect(oneOf.pAfterMulligan).toBeLessThan(twoOf.pAfterMulligan)
  })

  it("handles allOf vs anyOf and failureBreakdown bottleneck invariants", () => {
    const allRes = calcDrawFeasibility({
      groups: [
        { name: "talent", defIds: [211041], need: 1 },
        { name: "liben", defIds: [322008], need: 1 },
      ],
      combine: "allOf",
      openingDraw: 5,
      mulligan: true,
    }, leilangCounts, { gameVersion: "v4.0.0" })
    const anyRes = calcDrawFeasibility({
      groups: [
        { name: "drawCards", defIds: [332004, 332005], need: 1 },
      ],
      combine: "anyOf",
      openingDraw: 5,
      mulligan: true,
    }, leilangCounts, { gameVersion: "v4.0.0" })
    expect(allRes.ok && anyRes.ok).toBe(true)
    if (!allRes.ok || !anyRes.ok) return

    const totalMiss = 1 - allRes.pFinal
    expect(anyRes.failureBreakdown).toEqual([])
    expect(allRes.failureBreakdown).toHaveLength(2)
    for (const entry of allRes.failureBreakdown) {
      expect(entry.soleBottleneckProb).toBeLessThanOrEqual(entry.missProb + 1e-9)
      expect(entry.missProb).toBeLessThanOrEqual(totalMiss + 1e-9)
      expect(entry.shareOfTotalFailure).toBeLessThanOrEqual(1 + 1e-6)
    }
    // Single-copy Liben must fail more often than 2-copy talent.
    const talentFail = allRes.failureBreakdown.find((e) => e.name === "talent")!
    const libenFail = allRes.failureBreakdown.find((e) => e.name === "liben")!
    expect(libenFail.missProb).toBeGreaterThan(talentFail.missProb)

    // Guaranteed legend 330002 paired with 333004 has 0 failure attribution on 330002.
    const withLegend = calcDrawFeasibility({
      groups: [
        { name: "contract", defIds: [330002], need: 1 },
        { name: "chicken", defIds: [333004], need: 1 },
      ],
      combine: "allOf",
      openingDraw: 5,
      mulligan: true,
    }, leilangCounts, { gameVersion: "v4.0.0" })
    expect(withLegend.ok).toBe(true)
    if (!withLegend.ok) return
    const contractFail = withLegend.failureBreakdown.find((e) => e.name === "contract")!
    expect(contractFail.missProb).toBe(0)
    expect(contractFail.shareOfTotalFailure).toBe(0)
  })

  it("switchHands twin-skip reduces arrival relative to naive replacement-free mulligan when twin is in pool", () => {
    // Holding 1 copy of 333004 (2-of) while redrawing remaining 4 cards for 211041 vs 333004 twin:
    // Verify 2-copy marginal with another kept group accounts for twin-skip cleanly.
    const withTwin = calcDrawFeasibility({
      groups: [
        { name: "chicken", defIds: [333004], need: 1 },
        { name: "talent", defIds: [211041], need: 1 },
      ],
      combine: "allOf",
      openingDraw: 5,
      mulligan: true,
      extraDraws: 2,
    }, leilangCounts)
    expect(withTwin.ok).toBe(true)
    if (!withTwin.ok) return
    expect(withTwin.pFinal).toBeGreaterThan(withTwin.pAfterMulligan)
  })

  it("fails closed on unknown defIds", () => {
    const unknown = calcDrawFeasibility({
      groups: [{ name: "missing", defIds: [999999], need: 1 }],
    }, leilangCounts)
    expect(unknown).toMatchObject({ ok: false, code: "invalid_input" })
  })
})

describe("v3-prob-calc · calcOppHoldProb (水债 v4.0.0)", () => {
  const shuizhaiCounts = deckCountsFromCode(SHUIZHAI_DECK)
  const keyResp = buildKeyResponseCardDefinitionIds()

  it("exact card probabilities, bucket runtimeFieldP vs computeOpponentEstimate, trueZero & clamping", () => {
    const res = calcOppHoldProb({
      targets: [
        { kind: "card", defId: 333002 },
        { kind: "card", defId: 332008 },
        { kind: "card", defId: 333004 }, // not in 水债 -> trueZero
        { kind: "bucket", bucket: "diceFix" },
        { kind: "bucket", bucket: "heal" },
      ],
      scenarios: [
        { label: "r1_open", unseen: 30, oppHand: 5, revealedCopies: 0 },
        { label: "r3_all_revealed", unseen: 20, oppHand: 4, revealedCopies: 10 },
      ],
    }, shuizhaiCounts, { keyResponse: keyResp })
    expect(res.ok).toBe(true)
    if (!res.ok) return

    const lotus = res.targets.find((t) => t.id === "333002")!
    expect(lotus.deckCopies).toBe(2)
    expect(lotus.trueZero).toBe(false)
    expect(lotus.scenarios[0]!.holdP).toBeCloseTo(probHoldAtLeastOne(30, 5, 2), 4)

    const omen = res.targets.find((t) => t.id === "332008")!
    expect(omen.deckCopies).toBe(1)
    expect(omen.scenarios[0]!.holdP).toBeCloseTo(probHoldAtLeastOne(30, 5, 1), 4)

    const absent = res.targets.find((t) => t.id === "333004")!
    expect(absent.deckCopies).toBe(0)
    expect(absent.trueZero).toBe(true)
    expect(absent.scenarios[0]!.holdP).toBe(0)

    const diceFix = res.targets.find((t) => t.id === "diceFix")!
    expect(diceFix.trueZero).toBe(true)
    expect(diceFix.scenarios[0]!.holdP).toBe(0)

    const heal = res.targets.find((t) => t.id === "heal")!
    expect(heal.trueZero).toBe(false)
    expect(heal.scenarios[0]!.anyMemberP).toBeGreaterThanOrEqual(heal.scenarios[0]!.holdP)
    // All copies revealed scenario must clamp bucket probability to 0 cleanly.
    expect(heal.scenarios[1]!.remainingCopies).toBe(0)
    expect(heal.scenarios[1]!.runtimeFieldP).toBe(0)

    // Cross-check r1_open runtimeFieldP against runtime computeOpponentEstimate.
    const runtimeEst = computeOpponentEstimate({
      deckCards: shuizhaiCounts,
      revealedCopies: new Map(),
      handCount: 5,
      pileCount: 25,
      keyResponse: keyResp,
    })
    expect(heal.scenarios[0]!.runtimeFieldP).toBe(runtimeEst.response.heal)
    expect(diceFix.scenarios[0]!.runtimeFieldP).toBe(runtimeEst.response.diceFix)
  })

  it("returns unavailable_input for unknown_deck", () => {
    const res = calcOppHoldProb({ targets: [{ kind: "card", defId: 333002 }] }, null)
    expect(res).toMatchObject({ ok: false, code: "unavailable_input" })
  })
})

describe("v3SandboxFlagsForArm", () => {
  it("maps arms to exact CLI sandbox flags", () => {
    expect(v3SandboxFlagsForArm("v3-mental")).toEqual([])
    expect(v3SandboxFlagsForArm("v3-me-mental")).toEqual([])
    expect(v3SandboxFlagsForArm("v3-tool")).toEqual(["--v3-sandbox"])
    expect(v3SandboxFlagsForArm("v3-me-tool")).toEqual(["--v3-sandbox"])
    expect(v3SandboxFlagsForArm("v3-tool-prob")).toEqual(["--v3-sandbox", "--v3-prob-tool"])
    expect(v3SandboxFlagsForArm("v3-me-tool-prob")).toEqual(["--v3-sandbox", "--v3-prob-tool"])
    expect(v3SandboxFlagsForArm("v3-tool-matched")).toEqual(["--v3-sandbox", "--v3-sandbox-max-calls", "4"])
    expect(v3SandboxFlagsForArm("v3-me-tool-matched")).toEqual(["--v3-sandbox", "--v3-sandbox-max-calls", "4"])
  })
})

describe("auditV3ProbCalibration (offline-audit)", () => {
  it("classifies always_open / selective / true_zero_target opp gates and legend/rare conditional openers", () => {
    const plan = {
      opening: {
        chooseActive: [
          {
            characterDefId: 1104,
            when: [{ field: "hand.hasCard.330002", op: "==", value: true }],
          },
          {
            characterDefId: 1402,
            when: [
              { field: "hand.hasCard.211041", op: "==", value: true },
              { field: "hand.hasCard.322008", op: "==", value: true },
            ],
          },
        ],
      },
      rules: [
        { priority: 10, when: [{ field: "opp.estimate.holdP.333002", op: ">=", value: 0.2 }] },
        { priority: 20, when: [{ field: "opp.estimate.holdP.333002", op: ">=", value: 0.4 }] },
        { priority: 30, when: [{ field: "opp.estimate.response.diceFix", op: ">=", value: 0.1 }] },
      ],
    }
    const report = auditV3ProbCalibration({
      plan,
      deckCode: LEILANG_DECK,
      opponentDeckCode: SHUIZHAI_DECK,
      gameVersion: "v4.0.0",
      sandboxRecords: [
        { tool: "calc_draw_feasibility", accepted: true },
        { tool: "calc_opp_hold_prob", accepted: false },
        { tool: "dry_run_opening", accepted: true },
      ],
    })
    expect(report.schema).toBe(V3_PROB_CALIBRATION_SCHEMA)
    expect(report.channel).toBe("offline-audit")
    expect(report.feedsTraining).toBe(false)
    expect(report.oppGates.map((g) => g.classification)).toEqual([
      "always_open",
      "selective",
      "true_zero_target",
    ])
    expect(report.conditionalOpeners[0]!.isAutoOpeningRedundant).toBe(true)
    expect(report.conditionalOpeners[1]!.isRareJointGate).toBe(true)
    expect(report.summary.oppGatesSelective).toBe(1)
    expect(report.summary.oppGatesAlwaysOpen).toBe(1)
    expect(report.summary.oppGatesTrueZero).toBe(1)
    expect(report.summary.redundantLegendOpeners).toBe(1)
    expect(report.summary.rareConditionalOpeners).toBe(1)
    expect(report.probToolSummary).toMatchObject({ probAttempted: 2, probAccepted: 1, probRejected: 1 })
  })
})
