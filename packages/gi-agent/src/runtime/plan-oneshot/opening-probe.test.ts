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
 * opening-probe 单测（L1 判别层验收，设计 OPENING-EVIDENCE-DESIGN.md §3.2/§3.4）：
 * 预注册主端点表（写死在代码、不得按 run 挑）/ 单侧精确符号检验 / 配对读数 /
 * flip-gate（≥50% 阈值 + 配对不上不算未翻转）/ **判定词汇五档**（含零信息样本判
 * `insufficient`）/ 判定词与 strength **严格分离** / 段行渲染（same 渲染函数）。
 */

import { describe, expect, it } from "vitest"
import {
  binomOneSided,
  candidateLinesOf,
  flipGateOf,
  flipKeyOf,
  mechanismVerdictOf,
  OPENING_FLIP_THRESHOLD,
  OPENING_PRIMARY_ENDPOINTS,
  OPENING_PROBE_GUARDS,
  OPENING_PROBE_SECTIONS,
  openingComparisonLines,
  isGenericMechanicEndpointKey,
  openingEndpointValueOf,
  openingProbeComparisonOf,
  openingProbeLines,
  pairedEndpointReadingOf,
  signTestMdeOf,
  planLevelFlipGateOf,
  strengthReadoutOf,
  type OpeningEndpointPair,
  type OpeningProbeReport,
} from "./opening-probe.js"
import { openingEntriesSha256Of } from "./opening-candidate.js"
import type { OpeningOutcomeRow } from "./opening-outcome.js"

// ── 最小读数构造器 ────────────────────────────────────────────────────

function row(over: Partial<OpeningOutcomeRow> = {}): OpeningOutcomeRow {
  return {
    side: 0,
    firstActiveDefId: 1305,
    firstActiveEntityId: 101,
    hurtR1: 2,
    dealtR1: 6,
    actHpEndR1: 8,
    actDefEndR1: 1305,
    diceLeftR1: 1,
    diceUsableR1: 1,
    diceFacesR1: [3],
    leftFieldRound: null,
    defeatedRound: null,
    keptCardsPlayedR1: 2,
    mulliganTossedDefIds: [],
    mulliganTossedCount: 0,
    actionsR1: 9,
    winner: 0,
    rounds: 5,
    basis: "mutations",
    mechanics: {
      dealtThroughR3: 0,
      dealtByRound: [0, 0, 0],
      chongyunEInR2: null,
      frostFieldAtR3Start: null,
      sayuWolfBeforeR3: 0,
      sayuDealtThroughR3: 0,
      freezeR2R3: null,
      yelanBurstByT2End: null,
      notes: [],
    },
    ...over,
  }
}

function pairs(base: readonly number[], candidate: readonly number[]): OpeningEndpointPair[] {
  return base.map((v, i) => ({ seed: 1000 + i, base: v, candidate: candidate[i] as number }))
}

describe("预注册主端点表（写死、不按 run 挑）", () => {
  it("三节的主端点与方向 = 设计 §3.2 表 6", () => {
    expect(OPENING_PROBE_SECTIONS).toEqual(["chooseActive", "mulligan", "reroll"])
    expect(OPENING_PRIMARY_ENDPOINTS.chooseActive.primary).toMatchObject({ endpoint: "dealtR1", preferred: "higher" })
    expect(OPENING_PRIMARY_ENDPOINTS.mulligan.primary).toMatchObject({ endpoint: "keptCardsPlayedR1", preferred: "higher" })
    expect(OPENING_PRIMARY_ENDPOINTS.reroll.primary).toMatchObject({ endpoint: "diceUsableR1", preferred: "higher" })
    // 次级/对照列一律不含主端点，且 winner 只作对照
    for (const section of OPENING_PROBE_SECTIONS) {
      const eps = OPENING_PRIMARY_ENDPOINTS[section]
      expect(eps.secondary.some((s) => s.endpoint === eps.primary.endpoint)).toBe(false)
      expect(eps.secondary.some((s) => s.endpoint === "winner")).toBe(true)
    }
  })

  it("判定词汇刻意不含 adopt/reject（机制读数不是强度裁决）", () => {
    const joined = OPENING_PROBE_GUARDS.join(" ")
    expect(joined).toContain("NEVER authorise")
    expect(joined).toContain("plan:gate")
    expect(joined).not.toContain("adopt")
  })
})

describe("单侧精确符号检验", () => {
  it("与设计 §4.2 的实测值一致（n=16：12/16 ⇒ 0.0384；13/16 ⇒ 0.0105；3/16 ⇒ 0.9979）", () => {
    expect(binomOneSided(16, 12)).toBeCloseTo(0.0384, 4)
    expect(binomOneSided(16, 13)).toBeCloseTo(0.0106, 4)
    expect(binomOneSided(16, 3)).toBeCloseTo(0.9979, 3)
    expect(binomOneSided(0, 0)).toBe(1)
  })
})

describe("配对端点读数", () => {
  const spec = OPENING_PRIMARY_ENDPOINTS.chooseActive.primary
  it("逐种子差分 + 符号账 + bootstrap 区间（确定性）", () => {
    const reading = pairedEndpointReadingOf({
      endpoint: "dealtR1",
      role: "primary",
      spec,
      pairs: pairs([6, 7, 7, 3, 3, 6, 6, 7, 7, 6, 6, 6, 6, 10, 10, 10], [7, 5, 4, 5, 5, 4, 6, 5, 4, 5, 4, 4, 4, 7, 7, 9]),
      alpha: 0.05,
    })
    // 设计 §4.2 的实测行：+3/−12/=1，Δmean −1.31，p=0.0176
    expect(reading.n).toBe(16)
    expect(reading.pos).toBe(3)
    expect(reading.neg).toBe(12)
    expect(reading.zero).toBe(1)
    expect(reading.decisive).toBe(15)
    expect(reading.mean).toBeCloseTo(-1.3125, 3)
    expect(reading.pOneSided).toBeCloseTo(binomOneSided(15, 12), 6)
    expect(reading.pOneSided).toBeLessThan(0.05)
    expect(reading.favourableToCandidate).toBe(false)
    expect(reading.ci).not.toBeNull()
    expect((reading.ci as { lower: number }).lower).toBeLessThan(0)
  })

  it("同输入两次逐位相同（bootstrap 固定种子 ⇒ 可复跑）", () => {
    const p = pairs([1, 2, 3, 4], [2, 3, 5, 4])
    const a = pairedEndpointReadingOf({ endpoint: "dealtR1", role: "primary", spec, pairs: p, alpha: 0.05 })
    const b = pairedEndpointReadingOf({ endpoint: "dealtR1", role: "primary", spec, pairs: p, alpha: 0.05 })
    expect(a.ci).toEqual(b.ci)
  })
})

describe("flip-gate（归因前闸）", () => {
  const withRow = (seed: number, over: Partial<OpeningOutcomeRow>) => ({ seed, row: row(over) })

  it("判据键随节变；≥50% 才算过闸，且配对不上的种子不进 total", () => {
    expect(flipKeyOf("chooseActive")).toBe("firstActiveDefId")
    expect(flipKeyOf("mulligan")).toBe("mulliganTossed")
    expect(flipKeyOf("reroll")).toBe("rerollKeep")
    const base = [withRow(1, { firstActiveDefId: 1305 }), withRow(2, { firstActiveDefId: 1305 }), withRow(3, { firstActiveDefId: 1305 }), withRow(4, { firstActiveDefId: 1305 })]
    // 2/3 翻转 = 0.667 ≥ 0.5 ⇒ 过闸（seed 4 缺候选行 ⇒ 不进 total）
    const cand = [withRow(1, { firstActiveDefId: 1209 }), withRow(2, { firstActiveDefId: 1209 }), withRow(3, { firstActiveDefId: 1305 })]
    const gate = flipGateOf(base, cand, "firstActiveDefId")
    expect(gate).toMatchObject({ flipped: 2, total: 3, passed: true })
    expect(OPENING_FLIP_THRESHOLD).toBe(0.5)
  })

  it("未过半 ⇒ 不过闸（1/3）", () => {
    const base = [withRow(1, {}), withRow(2, {}), withRow(3, {})]
    const cand = [withRow(1, { firstActiveDefId: 1209 }), withRow(2, {}), withRow(3, {})]
    expect(flipGateOf(base, cand, "firstActiveDefId").passed).toBe(false)
  })

  it("mulligan 的判据 = 换出牌集合（同集合不同序 = 未翻转）", () => {
    const base = [withRow(1, { mulliganTossedDefIds: [3102, 3101] })]
    const cand = [withRow(1, { mulliganTossedDefIds: [3101, 3102] })]
    expect(flipGateOf(base, cand, "mulliganTossed").flipped).toBe(0)
    const cand2 = [withRow(1, { mulliganTossedDefIds: [3101] })]
    expect(flipGateOf(base, cand2, "mulliganTossed").flipped).toBe(1)
  })

  it("reroll 用**计划级** keepElements 身份（按构造成立，逐种子恒 100%）", () => {
    const base = [withRow(1, {}), withRow(2, {})]
    const cand = [withRow(1, {}), withRow(2, {})]
    expect(planLevelFlipGateOf(base, cand, "pyro,hydro,omni", "pyro,omni")).toMatchObject({ flipped: 2, total: 2, passed: true })
    expect(planLevelFlipGateOf(base, cand, "pyro,omni", "pyro,omni")).toMatchObject({ flipped: 0, passed: false })
  })
})

describe("判定词汇五档（阈值 = α/3 的 Bonferroni）", () => {
  const spec = OPENING_PRIMARY_ENDPOINTS.chooseActive.primary
  const passingGate = { key: "firstActiveDefId" as const, flipped: 8, total: 8, rate: 1, passed: true }
  const failingGate = { ...passingGate, flipped: 1, total: 8, rate: 0.125, passed: false }
  const reading = (b: readonly number[], c: readonly number[]) => pairedEndpointReadingOf({ endpoint: "dealtR1", role: "primary", spec, pairs: pairs(b, c), alpha: 0.05 })

  it("符号一致且 p < α/3 ⇒ mechanism-shift（16 种子 14 升）", () => {
    const b = Array.from({ length: 16 }, () => 5)
    const c = b.map((v, i) => (i < 14 ? v + 1 : v))
    const v = mechanismVerdictOf({ flipGate: passingGate, primary: reading(b, c), alpha: 0.05 })
    expect(v.verdict).toBe("mechanism-shift")
    expect(binomOneSided(14, 14)).toBeLessThan(0.05 / 3)
  })

  it("p < 0.05 但不过 α/3 ⇒ mechanism-flag（设计 §4.2 的 12/16 正是这一档）", () => {
    const b = Array.from({ length: 16 }, (_, i) => [6, 7, 7, 3, 3, 6, 6, 7, 7, 6, 6, 6, 6, 10, 10, 10][i] as number)
    const c = [7, 5, 4, 5, 5, 4, 6, 5, 4, 5, 4, 4, 4, 7, 7, 9]
    const primary = reading(b, c)
    const v = mechanismVerdictOf({ flipGate: passingGate, primary, alpha: 0.05 })
    expect(primary.pOneSided).toBeGreaterThan(0.05 / 3)
    expect(primary.pOneSided).toBeLessThan(0.05)
    expect(v.verdict).toBe("mechanism-flag")
    expect(v.reason).toContain("does not clear the multiple-comparison threshold")
  })

  it("p < α/3 但符号不一致 ⇒ 仍是 mechanism-flag，且理由点明**符号**而非阈值（防误读成「阈值不够」）", () => {
    const bb = Array.from({ length: 16 }, () => 5)
    const cc = bb.map((v, i) => (i < 15 ? v + 1 : i === 15 ? v - 2 : v))
    const primary = reading(bb, cc)
    const v = mechanismVerdictOf({ flipGate: passingGate, primary, alpha: 0.05 })
    expect(primary.pOneSided).toBeLessThan(0.05 / 3)
    expect(primary.pos).toBeGreaterThan(0)
    expect(primary.neg).toBeGreaterThan(0)
    expect(v.verdict).toBe("mechanism-flag")
    expect(v.reason).toContain("the sign is not consistent")
  })

  it("flip-gate 不过 ⇒ no-flip，且理由明写端点差不归因于 opening", () => {
    const b = Array.from({ length: 16 }, () => 5)
    const c = b.map((v, i) => (i < 14 ? v + 1 : v))
    const v = mechanismVerdictOf({ flipGate: failingGate, primary: reading(b, c), alpha: 0.05 })
    expect(v.verdict).toBe("no-flip")
    expect(v.reason).toContain("NOT attributable")
  })

  it("无一致方向且不显著 ⇒ no-shift", () => {
    const b = [1, 2, 3, 4, 5, 6, 7, 8]
    const c = [2, 1, 4, 3, 6, 5, 8, 7]
    const v = mechanismVerdictOf({ flipGate: passingGate, primary: reading(b, c), alpha: 0.05 })
    expect(v.verdict).toBe("no-shift")
  })

  it("**零信息样本**（逐种子差分全 0）⇒ insufficient，不读成「无位移」", () => {
    const b = [5, 5, 5, 5]
    const v = mechanismVerdictOf({ flipGate: passingGate, primary: reading(b, [...b]), alpha: 0.05 })
    expect(v.verdict).toBe("insufficient")
    expect(v.reason).toContain("zero information")
  })

  it("判定序：flip-gate 先行——决策没变**且**端点没动 ⇒ no-flip（no-op 候选的实测形态，设计 §3.2 步骤 3）", () => {
    const b = [5, 5, 5, 5]
    const v = mechanismVerdictOf({ flipGate: failingGate, primary: reading(b, [...b]), alpha: 0.05 })
    expect(v.verdict).toBe("no-flip")
    expect(v.reason).toContain("1/8")
  })

  it("配对数 < 2（bootstrap 在 n=1 上不可用）⇒ insufficient", () => {
    const v = mechanismVerdictOf({ flipGate: passingGate, primary: reading([5], [6]), alpha: 0.05 })
    expect(v.verdict).toBe("insufficient")
  })
})

describe("强度通道的零信息自证（MDE80）", () => {
  it("胜率差分的 sd/MDE80 可算，且平局（全 0 差分）时 MDE80 = 0 不伪造区间", () => {
    const zero = strengthReadoutOf(pairs([1, 0, 1, 0], [1, 0, 1, 0]))
    expect(zero.n).toBe(4)
    expect(zero.meanHalfScore).toBe(0)
    expect(zero.mde80HalfScore).toBe(0)
    const mixed = strengthReadoutOf(pairs([1, 0, 1, 0, 1, 0, 1, 0], [0, 1, 0, 1, 1, 0, 0, 1]))
    expect(mixed.sd).not.toBeNull()
    expect(mixed.mde80HalfScore).toBeGreaterThan(0.2)
  })
})

describe("段行渲染（段 ≡ CLI report 同源）", () => {
  const report = (): OpeningProbeReport => {
    const b = Array.from({ length: 16 }, (_, i) => [6, 7, 7, 3, 3, 6, 6, 7, 7, 6, 6, 6, 6, 10, 10, 10][i] as number)
    const c = [7, 5, 4, 5, 5, 4, 6, 5, 4, 5, 4, 4, 4, 7, 7, 9]
    const eps = OPENING_PRIMARY_ENDPOINTS.chooseActive
    const primary = pairedEndpointReadingOf({ endpoint: "dealtR1", role: "primary", spec: eps.primary, pairs: pairs(b, c), alpha: 0.05 })
    const gate = { key: "firstActiveDefId" as const, flipped: 16, total: 16, rate: 1, passed: true }
    const verdict = mechanismVerdictOf({ flipGate: gate, primary, alpha: 0.05 })
    return {
      version: "OpeningProbeV1",
      runDir: "runs/r0/laixiao-side0",
      side: 0,
      planFile: "plans/laixiao.r0.json",
      planId: "0f3167f53340",
      gameVersion: "v4.8.0",
      seedBase: 99600010,
      games: 16,
      seeds: b.map((_, i) => 99600010 + i),
      baselineSource: "fresh-arm",
      sections: ["chooseActive"],
      currentOpening: { chooseActiveDefIds: [1305], mulliganRuleCount: 18, reroll: { keepElements: ["pyro", "hydro", "omni"], minKeep: 2 } },
      baseline: {
        profile: {
          games: 16,
          wins: 8,
          losses: 8,
          rows: [],
          cohorts: [{ firstActiveDefId: 1305, games: 16, wins: 8, hurtR1: [2, 3], dealtR1: b, hpEndR1: [8, 6], diceLeftR1: [1, 2], leftFieldByRound4: 14, defeatedByRound6: 8 }],
          bases: ["mutations"],
        },
        coverage: [{ method: "chooseActive", entries: 16, matched: 16 }, { method: "switchHands", entries: 16, matched: 16 }, { method: "reroll", entries: 96, matched: 0 }],
      },
      candidates: [{
        section: "chooseActive",
        label: "chooseActive-1209",
        value: "1209",
        planId: "68139d77608a",
        runDir: "runs/chooseActive-1209",
        flipGate: gate,
        primary,
        secondary: [pairedEndpointReadingOf({ endpoint: "hurtR1", role: "secondary", spec: eps.secondary[0], pairs: pairs([2, 3], [2, 3]), alpha: 0.05 })],
        verdict: verdict.verdict,
        favourableToCandidate: primary.favourableToCandidate,
        verdictReason: verdict.reason,
      }],
      endpointsTested: 1,
      alpha: 0.05,
      alphaAdjusted: 0.05 / 3,
      strengthReadout: strengthReadoutOf(pairs(b, c.map((v, i) => (i % 2 === 0 ? (v > 5 ? 0 : 1) : (v > 5 ? 1 : 0))))),
      guards: OPENING_PROBE_GUARDS,
      warnings: [],
    }
  }

  it("段行含：现状 / 覆盖账（reroll 明写 not measurable）/ 描述层 NOTE / 候选读音与判定 / 强度未裁决", () => {
    const lines = openingProbeLines(report()).join("\n")
    expect(lines).toContain("current opening: chooseActive [1305]")
    expect(lines).toContain("reroll not measurable: 96/96 rows dropped")
    expect(lines).toContain("NOT a defect verdict and it does NOT identify a better opening")
    expect(lines).toContain("chooseActive -> 1209: flip 16/16")
    expect(lines).toContain("verdict: mechanism-flag (direction unfavourable to the candidate)")
    expect(lines).toContain("strength: NOT adjudicated here")
    expect(lines).toContain("endpoints tested = 1 primary endpoint(s); adjusted threshold alpha/3 = 0.0167")
  })

  it("候选行自带 flip 与次级摘要（同一渲染函数给段与 report.md 用）", () => {
    const lines = candidateLinesOf(report().candidates[0] as OpeningProbeReport["candidates"][number], 16).join("\n")
    expect(lines).toContain("flip 16/16")
    expect(lines).toContain("secondary:")
  })
})

describe("候选内容绑定（entries + canonical JSON 摘要）", () => {
  it("带摘要的候选：段行打印可复制的 entries 与 sha256（首改闸的绑定对象）", () => {
    const entries = [{ characterDefId: 1209, reason: "candidate chooseActive-1209" }]
    const candidate = {
      section: "chooseActive" as const,
      label: "chooseActive-1209",
      value: "1209",
      planId: "cand",
      runDir: "runs/cand",
      flipGate: { key: "firstActiveDefId" as const, flipped: 4, total: 4, rate: 1, passed: true },
      primary: pairedEndpointReadingOf({ endpoint: "dealtR1", role: "primary", spec: OPENING_PRIMARY_ENDPOINTS.chooseActive.primary, pairs: pairs([6, 7, 7, 3], [7, 7, 6, 4]), alpha: 0.05 }),
      secondary: [],
      verdict: "mechanism-shift" as const,
      favourableToCandidate: true,
      verdictReason: "ok",
      entries,
      entriesSha256: openingEntriesSha256Of(entries),
    }
    const lines = candidateLinesOf(candidate, 4).join("\n")
    expect(lines).toContain(`tested entries (the first revise_opening must reproduce this exactly; sha256 ${openingEntriesSha256Of(entries)}):`)
    expect(lines).toContain('{"characterDefId":1209,"reason":"candidate chooseActive-1209"}')
  })

  it("旧旁档（无摘要）明写只可读、不可授权改写", () => {
    const entries = [{ characterDefId: 1209, reason: "candidate" }]
    const candidate = {
      section: "chooseActive" as const,
      label: "chooseActive-legacy",
      value: "1209",
      planId: "cand",
      runDir: "runs/cand",
      flipGate: { key: "firstActiveDefId" as const, flipped: 1, total: 2, rate: 0.5, passed: true },
      primary: pairedEndpointReadingOf({ endpoint: "dealtR1", role: "primary", spec: OPENING_PRIMARY_ENDPOINTS.chooseActive.primary, pairs: pairs([1, 2], [2, 3]), alpha: 0.05 }),
      secondary: [],
      verdict: "mechanism-flag" as const,
      favourableToCandidate: true,
      verdictReason: "ok",
    }
    const lines = candidateLinesOf(candidate, 2).join("\n")
    expect(lines).toContain("no candidate content digest (legacy OpeningProbeV1)")
    expect(lines).toContain("no opening rewrite can be authorised")
    // 摘要函数本身与 entries 无关地稳定（canonical JSON）
    expect(openingEntriesSha256Of(entries)).toHaveLength(64)
  })
})

// ── P1-8 多候选统计校正 ─────────────────────────────────────────────────

describe("α/(3×候选数)（多重比较校正）", () => {
  const spec = OPENING_PRIMARY_ENDPOINTS.chooseActive.primary
  const passGate = (n: number) => ({ key: "firstActiveDefId" as const, flipped: n, total: n, rate: 1, passed: true })
  // 6/6 全同向 ⇒ p = 1/64 = 0.015625：过 α/3=0.0167，但不过 α/6=0.00833
  const sixAllUp = () => pairedEndpointReadingOf({
    endpoint: "dealtR1",
    role: "primary",
    spec,
    pairs: pairs([5, 5, 5, 5, 5, 5], [6, 6, 6, 6, 6, 6]),
    alpha: 0.05,
  })

  it("候选数 2 ⇒ 阈值 α/6，同一读数从 mechanism-shift 降为 mechanism-flag，理由打印实际分母", () => {
    const primary = sixAllUp()
    expect(primary.pOneSided).toBeCloseTo(1 / 64, 10)
    const single = mechanismVerdictOf({ flipGate: passGate(6), primary, alpha: 0.05 })
    expect(single.verdict).toBe("mechanism-shift")
    const two = mechanismVerdictOf({ flipGate: passGate(6), primary, alpha: 0.05, candidatesTested: 2 })
    expect(two.verdict).toBe("mechanism-flag")
    expect(two.reason).toContain("alpha/(3×2)=0.0083")
  })

  it("候选数缺省 / 1 ⇒ 旧口径 α/3（理由文案逐字节不变）", () => {
    const primary = sixAllUp()
    const legacy = mechanismVerdictOf({ flipGate: passGate(6), primary, alpha: 0.05 })
    const one = mechanismVerdictOf({ flipGate: passGate(6), primary, alpha: 0.05, candidatesTested: 1 })
    expect(legacy).toEqual(one)
    expect(one.reason).toContain("< alpha/3=0.0167")
  })

  it("候选数越大门槛越紧（k=3 ⇒ α/9）", () => {
    const primary = sixAllUp()
    const three = mechanismVerdictOf({ flipGate: passGate(6), primary, alpha: 0.05, candidatesTested: 3 })
    expect(three.verdict).toBe("mechanism-flag")
    expect(three.reason).toContain("alpha/(3×3)=0.0056")
  })
})

describe("最小可检测差（符号检验口径 MDE）", () => {
  it("n=16, α/6 ⇒ 需要 14/16 同向非零差分（87.5pp）", () => {
    const mde = signTestMdeOf(16, 0.05 / 6)
    expect(mde).not.toBeNull()
    expect(mde?.n).toBe(16)
    expect(mde?.decisive).toBe(14)
    expect(mde?.share).toBeCloseTo(14 / 16, 10)
    expect(signTestMdeOf(16, 0.05 / 3)?.decisive).toBe(13)
  })

  it("样本太小（n=4, α/6）⇒ null：任何符号计数都过不了阈值，必须明写「读不出」而不是 no-shift", () => {
    expect(signTestMdeOf(4, 0.05 / 6)).toBeNull()
    expect(signTestMdeOf(0, 0.0167)).toBeNull()
    expect(signTestMdeOf(16, 0)).toBeNull()
  })
})

describe("多候选比较产物（comparison：端点 / n / 为什么没选它）", () => {
  const spec = OPENING_PRIMARY_ENDPOINTS.chooseActive.primary
  const readingOf = (label: string, planId: string, b: number[], c: number[], verdict: "mechanism-shift" | "no-shift"): Parameters<typeof openingProbeComparisonOf>[0]["readings"][number] => {
    const primary = pairedEndpointReadingOf({ endpoint: "dealtR1", role: "primary", spec, pairs: pairs(b, c), alpha: 0.05 })
    return {
      section: "chooseActive",
      label,
      value: label,
      planId,
      runDir: `runs/${label}`,
      flipGate: { key: "firstActiveDefId" as const, flipped: b.length, total: b.length, rate: 1, passed: true },
      primary,
      secondary: [],
      verdict,
      favourableToCandidate: primary.favourableToCandidate,
      verdictReason: `${label} reason`,
      frozenPlan: {
        file: `plans/${label}.json`,
        sha256: "a".repeat(64),
        planId,
        parentPlanId: "base",
        diff: [{ path: "opening.chooseActive[0].characterDefId", before: 1104, after: 2203 }],
        diffSummary: { opening: 1 },
      },
    }
  }

  const readings = () => [
    readingOf("frozen-aaa", "aaa", [5, 5, 5, 5, 5, 5, 5, 5], [6, 6, 6, 6, 6, 6, 6, 6], "mechanism-shift"),
    readingOf("frozen-bbb", "bbb", [5, 5, 5, 5], [5, 6, 4, 5], "no-shift"),
  ]

  it("阈值 = α/(3×k)；每候选落端点与 n；选中者必有规则，未选者写明机械理由", () => {
    const comparison = openingProbeComparisonOf({ readings: readings(), alpha: 0.05 })
    expect(comparison.version).toBe("OpeningProbeComparisonV1")
    expect(comparison.threshold).toEqual({ sections: 3, candidates: 2, denominator: 6, threshold: 0.05 / 6 })
    expect(comparison.entries.map((e) => e.n)).toEqual([8, 4])
    expect(comparison.entries[0]?.primary.endpoint).toBe("dealtR1")
    // n=8、α/6=0.00833：需要 8/8 同向（1/256）才达标
    expect(comparison.entries[0]?.mde?.decisive).toBe(8)
    expect(comparison.selection.selectedLabel).toBe("frozen-aaa")
    expect(comparison.entries[0]?.selected).toBe(true)
    expect(comparison.entries[0]?.whyNotSelected).toBeNull()
    expect(comparison.entries[1]?.selected).toBe(false)
    expect(comparison.entries[1]?.whyNotSelected).toContain("not selected")
    expect(comparison.entries[1]?.whyNotSelected).toContain("no-shift")
    expect(comparison.entries[1]?.n).toBe(4)
    expect(comparison.selection.selectionBias).toContain("NOT a strength verdict")
    expect(comparison.selection.selectionBias).toContain("fresh seeds")
  })


  it("报告判 mechanism-shift 但过不了**本次 k** 的校正阈值 ⇒ 不选，并写明是校正导致的读不出", () => {
    // n=6、6/6 同向：p=1/64=0.0156 过 α/3 但不过 α/6
    const borderline: Parameters<typeof openingProbeComparisonOf>[0]["readings"] = [
      readingOf("frozen-ddd", "ddd", [5, 5, 5, 5, 5, 5], [6, 6, 6, 6, 6, 6], "mechanism-shift"),
      readingOf("frozen-eee", "eee", [5, 5, 5, 5], [5, 5, 5, 6], "no-shift"),
    ]
    const comparison = openingProbeComparisonOf({ readings: borderline, alpha: 0.05 })
    expect(comparison.selection.selectedLabel).toBeNull()
    expect(comparison.entries[0]?.whyNotSelected).toContain("does not clear")
    expect(comparison.entries[0]?.whyNotSelected).toContain("correction")
    expect(comparison.entries[0]?.mde).toBeNull()
  })

  it("预注册候选数 > 本次实跑候选数 ⇒ 阈值/MDE/未选理由同用预注册 k（3 声明 2 实跑）", () => {
    const comparison = openingProbeComparisonOf({ readings: readings(), alpha: 0.05, candidatesTested: 3 })
    expect(comparison.threshold).toEqual({ sections: 3, candidates: 3, denominator: 9, threshold: 0.05 / 9 })
    // n=8 的候选在该阈值下仍可读（8/8 同向 = 1/256 < α/9）；n=4 的候选 mde 为 null
    expect(comparison.entries[0]?.mde?.threshold).toBe(0.05 / 9)
    expect(comparison.entries[1]?.mde).toBeNull()
    // 未选中理由里的分母与阈值也必须同源（不能按 readings.length 回落到 2）
    const noEligible = openingProbeComparisonOf({
      readings: [readingOf("frozen-fff", "fff", [5, 5, 5, 5], [5, 5, 5, 6], "no-shift")],
      alpha: 0.05,
      candidatesTested: 3,
    })
    expect(noEligible.entries[0]?.whyNotSelected).toContain("alpha/(3×3)")
    expect(noEligible.threshold.denominator).toBe(9)
  })
  it("没有任何候选达标 ⇒ 不选（no-shift 不是失败，只是不构成选择）", () => {
    const comparison = openingProbeComparisonOf({
      readings: [readingOf("frozen-ccc", "ccc", [5, 5, 5, 5], [5, 5, 5, 6], "no-shift")],
      alpha: 0.05,
    })
    expect(comparison.selection.selectedLabel).toBeNull()
    expect(comparison.entries[0]?.whyNotSelected).toContain("does not choose")
  })

  it("给出完整计划时逐对核对机制化差异（opening≥1 + 规则/时序≥1）", () => {
    const base = {
      planId: "base",
      opening: { chooseActive: [{ characterDefId: 1104, reason: "x" }] },
      rules: [{ priority: 30, then: { action_case: "declareEnd" }, reason: "end" }],
    }
    const a = { ...base, planId: "aaa", opening: { chooseActive: [{ characterDefId: 2203, reason: "x" }] } }
    const b = {
      ...base,
      planId: "bbb",
      opening: { chooseActive: [{ characterDefId: 1507, reason: "x" }] },
      rules: [{ priority: 10, then: { action_case: "useSkill" }, reason: "skill" }, base.rules[0]],
    }
    const comparison = openingProbeComparisonOf({
      readings: readings(),
      alpha: 0.05,
      plans: { "frozen-aaa": a, "frozen-bbb": b },
    })
    expect(comparison.pairwise).toHaveLength(1)
    expect(comparison.pairwise[0]).toMatchObject({ a: "frozen-aaa", b: "frozen-bbb", ok: true })
    expect(comparison.pairwise[0]?.opening).toBeGreaterThanOrEqual(1)
    expect(comparison.pairwise[0]?.rules).toBeGreaterThanOrEqual(1)
    const lines = openingComparisonLines(comparison).join("\n")
    expect(lines).toContain("corrected threshold alpha/(3×2)=0.0083")
    expect(lines).toContain("mechanism diff frozen-aaa vs frozen-bbb: ok")
    expect(lines).toContain("selection bias:")
  })
})

describe("段行打印分母 / MDE / 选择偏差（P1-8）", () => {
  const build = (): OpeningProbeReport => JSON.parse(JSON.stringify({
    version: "OpeningProbeV1",
    runDir: "runs/x",
    side: 0,
    planFile: "plans/p.json",
    planId: "abc",
    gameVersion: "v4.8.0",
    seedBase: 1,
    games: 2,
    seeds: [1, 2],
    baselineSource: "fresh-arm",
    sections: ["chooseActive"],
    currentOpening: { chooseActiveDefIds: [1305], mulliganRuleCount: 0, reroll: null },
    baseline: { profile: { games: 2, wins: 1, losses: 1, rows: [], cohorts: [], bases: ["mutations"] }, coverage: [] },
    candidates: [],
    endpointsTested: 2,
    candidatesTested: 2,
    alpha: 0.05,
    alphaAdjusted: 0.05 / 6,
    mde: { n: 16, threshold: 0.05 / 6, decisive: 14, share: 14 / 16 },
    selectionBias: "best-of-k selection on the same sample inflates the winner's p-value (NOT a strength verdict)",
    strengthReadout: { endpoint: "winner", n: 0, meanHalfScore: null, sd: null, mde80HalfScore: null },
    guards: OPENING_PROBE_GUARDS,
    warnings: [],
  })) as OpeningProbeReport

  it("候选数 >1 时段尾行打印 3×k 分母与 α/(3k)，并渲染 MDE 与选择偏差", () => {
    const lines = openingProbeLines(build()).join("\n")
    expect(lines).toContain("adjusted threshold alpha/(3×2) = 0.0083")
    expect(lines).toContain("3 pre-registered sections × 2 candidates = 6 primary endpoint tests")
    expect(lines).toContain("minimum detectable difference: at n=16 paired seeds the sign test needs 14/16")
    expect(lines).toContain("(87.5pp)")
    expect(lines).toContain("selection bias: best-of-k selection on the same sample")
  })

  it("旧报告（无 candidatesTested/mde/selectionBias）逐字节维持旧段行", () => {
    const report = build()
    delete report.candidatesTested
    delete report.mde
    delete report.selectionBias
    const lines = openingProbeLines(report).join("\n")
    expect(lines).toContain("adjusted threshold alpha/3 = ")
    expect(lines).not.toContain("candidates =")
    expect(lines).not.toContain("minimum detectable difference")
    expect(lines).not.toContain("selection bias:")
  })
})

// ── P1-6 通用机制事实端点（不写死 A/B 牌组）──────────────────────────────

function factsOf(over: Record<string, unknown> = {}) {
  return {
    maxRound: 4,
    damageEventsSeen: 3,
    reactionEventsSeen: 1,
    skillUses: [
      { characterDefId: 1104, skillId: 11042, count: 2, firstRound: 2, byRound: { 2: 2 } },
    ],
    attachedEntities: [{ characterDefId: 1507, entityDefId: 311303, firstRound: 1 }],
    reactions: [{ reactionType: 106, targetSide: "opponent" as const, count: 2, byRound: { 2: 1, 3: 1 } }],
    damage: [{ defId: 1507, credit: "attribution" as const, total: 6, byRound: { 2: 3, 3: 3 } }],
    combatStatusAtRoundStart: { 3: [111041] },
    ...over,
  }
}

function rowWithFacts(facts: unknown): OpeningOutcomeRow {
  return { ...row(), mechanics: { ...row().mechanics, facts: facts as never } }
}

describe("通用机制端点（P1-6；缺数据 = insufficient 不补 0）", () => {
  it("键语法闭集：五类通用键合法，拼错/缺窗口拒绝", () => {
    for (const key of [
      "skillUses:1104:11042:2-2",
      "equipmentBefore:1507:311303:3",
      "reaction:106:opp:2-3",
      "damage:1507:2-3",
      "combatStatus:111041:3",
    ]) {
      expect(isGenericMechanicEndpointKey(key), key).toBe(true)
    }
    for (const key of ["skillUses:1104", "reaction:106:sideways:2-3", "damage:1507:3", "combatStatus:x:3", "winner"]) {
      expect(isGenericMechanicEndpointKey(key), key).toBe(false)
    }
  })

  it("有 facts 时按通用查询投影；旧 A/B 端点仍走旧投影（逐字段不变）", () => {
    const gameRow = rowWithFacts(factsOf())
    expect(openingEndpointValueOf(gameRow, "skillUses:1104:11042:2-2")).toBe(2)
    expect(openingEndpointValueOf(gameRow, "equipmentBefore:1507:311303:3")).toBe(1)
    expect(openingEndpointValueOf(gameRow, "reaction:106:opp:2-3")).toBe(2)
    expect(openingEndpointValueOf(gameRow, "damage:1507:2-3")).toBe(6)
    expect(openingEndpointValueOf(gameRow, "combatStatus:111041:3")).toBe(1)
    expect(openingEndpointValueOf(gameRow, "combatStatus:111042:3")).toBe(0)
    // 旧键不受通用层影响
    expect(openingEndpointValueOf(gameRow, "dealtR1")).toBe(gameRow.dealtR1)
  })

  it("窗口不可读 / 无 facts ⇒ null（insufficient；配对剔除而不是当 0）", () => {
    const gameRow = rowWithFacts(factsOf({ maxRound: 1 }))
    expect(openingEndpointValueOf(gameRow, "skillUses:1104:11042:2-2")).toBeNull()
    expect(openingEndpointValueOf(gameRow, "reaction:106:opp:2-3")).toBeNull()
    expect(openingEndpointValueOf(gameRow, "combatStatus:111041:3")).toBeNull()
    // 旧旁档（无 facts 键）：通用端点读 insufficient，不伪造 0
    expect(openingEndpointValueOf(row(), "skillUses:1104:11042:2-2")).toBeNull()
    expect(openingEndpointValueOf(row(), "damage:1507:1-3")).toBeNull()
  })
})
