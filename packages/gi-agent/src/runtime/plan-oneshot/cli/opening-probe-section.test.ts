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
 * `# Opening probe` 注入段单测（L2 通道层验收，设计 §3.3）：
 * - 无旁档 ⇒ 段为空串（**旧路径逐字节不变**）；
 * - 有旁档 ⇒ 段 = 口径自描述头 + `openingProbeLines` 的逐字段读数（段 ≡ CLI report 同源）；
 * - 旁档存在但读不出/版本不符 ⇒ **一行英文降级说明**（不阻断、中文原文只进 `error`）；
 * - 多证据目录 ⇒ 逐组 `## Opponent group` 组头。
 */

import { describe, expect, it } from "vitest"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  countDegradedOpeningProbeGroups,
  countOpeningProbeCandidates,
  countOpeningProbeFlags,
  formatOpeningProbeSection,
  loadOpeningProbeGroups,
  openingProbeSidecarNameOf,
  parseOpeningProbeSidecar,
  type OpeningProbeGroup,
} from "./opening-probe-section.js"
import { OPENING_PROBE_GUARDS, type OpeningProbeReport } from "../opening-probe.js"

function report(over: Partial<OpeningProbeReport> = {}): OpeningProbeReport {
  return {
    version: "OpeningProbeV1",
    runDir: "batches/r0/laixiao-side0",
    side: 0,
    planFile: "plans/laixiao.r0.json",
    planId: "0f3167f53340",
    gameVersion: "v4.8.0",
    seedBase: 99600010,
    games: 8,
    seeds: [99600010, 99600011],
    baselineSource: "fresh-arm",
    sections: ["chooseActive"],
    currentOpening: { chooseActiveDefIds: [1305], mulliganRuleCount: 18, reroll: { keepElements: ["pyro", "hydro", "omni"], minKeep: 2 } },
    baseline: {
      profile: {
        games: 2,
        wins: 1,
        losses: 1,
        rows: [],
        cohorts: [{ firstActiveDefId: 1305, games: 2, wins: 1, hurtR1: [2, 4], dealtR1: [6, 7], hpEndR1: [8, 6], diceLeftR1: [1, 2], leftFieldByRound4: 2, defeatedByRound6: 1 }],
        bases: ["mutations"],
      },
      coverage: [{ method: "chooseActive", entries: 2, matched: 2 }, { method: "reroll", entries: 12, matched: 0 }],
    },
    candidates: [],
    endpointsTested: 0,
    alpha: 0.05,
    alphaAdjusted: 0.05 / 3,
    strengthReadout: { endpoint: "winner", n: 2, meanHalfScore: 0, sd: 0.7, mde80HalfScore: 1.4 },
    guards: OPENING_PROBE_GUARDS,
    warnings: [],
    ...over,
  }
}

async function tempRunDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "opening-probe-section-"))
}

describe("parseOpeningProbeSidecar（版本闸）", () => {
  it("version 判别键不符即拒（防旧/异源旁档被静默当本报告读）", () => {
    expect(() => parseOpeningProbeSidecar({ version: "AnchorAssertionsV1" })).toThrow(/OpeningProbeV1/)
    expect(() => parseOpeningProbeSidecar(null)).toThrow(/不是对象/)
    expect(() => parseOpeningProbeSidecar({ version: "OpeningProbeV1" })).toThrow(/baseline.profile/)
  })

  it("缺增量可选键时补空数组（宽松读取，渲染退化而不抛）", () => {
    const parsed = parseOpeningProbeSidecar({
      version: "OpeningProbeV1",
      baseline: { profile: { games: 0, wins: 0, losses: 0, rows: [], cohorts: [], bases: [] } },
      candidates: [],
    })
    expect(parsed.baseline.coverage).toEqual([])
    expect(parsed.warnings).toEqual([])
    expect(parsed.seeds).toEqual([])
  })
})

describe("formatOpeningProbeSection（无旁档 ⇒ 不注入）", () => {
  it("全部组都无旁档 ⇒ 空串（旧路径逐字节不变的机械保证）", () => {
    const groups: OpeningProbeGroup[] = [
      { label: "g0", report: null, absent: true },
      { label: "g1", report: null, absent: true },
    ]
    expect(formatOpeningProbeSection(groups)).toBe("")
  })

  it("有空组 + 有旁档组 ⇒ 只渲染有旁档的组（空组不出现降级行）", () => {
    const section = formatOpeningProbeSection([
      { label: "g0", report: null, absent: true },
      { label: "g1", report: report(), absent: false },
    ])
    expect(section).toContain("# Opening probe")
    expect(section).not.toContain("## Opponent group")
    expect(section).not.toContain("skipped")
    expect(section).toContain("current opening: chooseActive [1305]")
  })

  it("装载失败（旁档在但读不出）⇒ 一行英文降级说明，中文原文不进段文本", () => {
    const section = formatOpeningProbeSection([{
      label: "g0",
      report: null,
      absent: false,
      error: "旁档根节点不是对象",
      degradedReason: "plan.side0.opening-probe.json exists but could not be read as an OpeningProbeV1 sidecar",
    }])
    expect(section).toContain("opening-probe sidecar skipped: plan.side0.opening-probe.json exists but could not be read")
    expect(section).not.toContain("旁档根节点不是对象")
  })

  it("多组 ⇒ 逐组 `## Opponent group: <label>` 组头", () => {
    const section = formatOpeningProbeSection([
      { label: "laixiao-side0", report: report(), absent: false },
      { label: "shuizao-side0", report: report(), absent: false },
    ])
    expect(section).toContain("## Opponent group: laixiao-side0")
    expect(section).toContain("## Opponent group: shuizao-side0")
  })
})

describe("loadOpeningProbeGroups（run 目录只读装载）", () => {
  it("旁档名 = plan.side<N>.opening-probe.json；缺文件 = absent（不是降级）", async () => {
    const dir = await tempRunDir()
    expect(openingProbeSidecarNameOf(1)).toBe("plan.side1.opening-probe.json")
    const groups = await loadOpeningProbeGroups([{ label: "g", dir }], 0)
    expect(groups[0]).toMatchObject({ report: null, absent: true })
    expect(countDegradedOpeningProbeGroups(groups)).toBe(0)
  })

  it("旁档存在且合法 ⇒ report 装载（计数辅助可读）", async () => {
    const dir = await tempRunDir()
    await writeFile(join(dir, openingProbeSidecarNameOf(0)), JSON.stringify(report()), "utf-8")
    const groups = await loadOpeningProbeGroups([{ label: "g", dir }], 0)
    expect(groups[0]?.report?.planId).toBe("0f3167f53340")
    expect(countOpeningProbeCandidates(groups)).toBe(0)
    expect(countDegradedOpeningProbeGroups(groups)).toBe(0)
  })

  it("旁档存在但 JSON 坏 ⇒ 降级一行（不抛、不阻断 reflect）", async () => {
    const dir = await tempRunDir()
    await mkdir(join(dir, "game-0001"), { recursive: true })
    await writeFile(join(dir, openingProbeSidecarNameOf(0)), "{ not json", "utf-8")
    const groups = await loadOpeningProbeGroups([{ label: "g", dir }], 0)
    expect(groups[0]?.absent).toBe(false)
    expect(groups[0]?.report).toBeNull()
    expect(groups[0]?.error).toBeTruthy()
    expect(countDegradedOpeningProbeGroups(groups)).toBe(1)
    expect(formatOpeningProbeSection(groups)).toContain("sidecar skipped")
  })

  it("mechanism-* 计数只数 shift/flag 两档（no-shift/no-flip/insufficient 不计）", async () => {
    const dir = await tempRunDir()
    const base = report()
    const mk = (verdict: string) => ({
      section: "chooseActive" as const,
      label: "chooseActive-1209",
      value: "1209",
      planId: "x",
      runDir: "runs/x",
      flipGate: { key: "firstActiveDefId" as const, flipped: 8, total: 8, rate: 1, passed: true },
      primary: { endpoint: "dealtR1" as const, role: "primary" as const, preferred: "higher" as const, rationale: "", pairs: [], n: 0, decisive: 0, pos: 0, neg: 0, zero: 0, mean: null, median: null, pOneSided: 1, ci: null, favourableToCandidate: null },
      secondary: [],
      verdict,
      favourableToCandidate: null,
      verdictReason: "",
    })
    await writeFile(join(dir, openingProbeSidecarNameOf(0)), JSON.stringify(report({
      candidates: [mk("mechanism-shift"), mk("no-flip"), mk("mechanism-flag")] as OpeningProbeReport["candidates"],
    })), "utf-8")
    const groups = await loadOpeningProbeGroups([{ label: "g", dir }], 0)
    expect(countOpeningProbeCandidates(groups)).toBe(3)
    expect(countOpeningProbeFlags(groups)).toBe(2)
    expect(base.candidates).toEqual([])
  })
})

// 2026-10-27（路线级反思批）：portfolio × route-audit 的生效层闸。
describe("loadOpeningProbeGroups（portfolio 生效层闸；route-audit 消费侧）", () => {
  it("planId 与生效层一致 ⇒ 合法装载，组头多一行 Effective layer", async () => {
    const dir = await tempRunDir()
    await writeFile(join(dir, openingProbeSidecarNameOf(0)), JSON.stringify(report({ planId: "aaaa11112222" })), "utf-8")
    const groups = await loadOpeningProbeGroups([{ label: "g", dir, layer: { layer: "single:hongniu", planId: "aaaa11112222" } }], 0)
    expect(groups[0]?.report).not.toBeNull()
    expect(groups[0]?.layer).toBe("single:hongniu")
    expect(groups[0]?.layerMismatch).toBeUndefined()
    const section = formatOpeningProbeSection(groups)
    expect(section).toContain("Effective layer: single:hongniu")
    expect(section).not.toContain("sidecar skipped")
  })

  it("planId 不符（错层 / 旧代）⇒ 报告被拒、候选为 0、段内只有降级行", async () => {
    const dir = await tempRunDir()
    await writeFile(join(dir, openingProbeSidecarNameOf(0)), JSON.stringify(report({
      planId: "oldTree00001",
      candidates: [{
        section: "chooseActive",
        label: "chooseActive-1209",
        value: "1209",
        planId: "cand11111111",
        runDir: "runs/c",
        flipGate: { key: "firstActiveDefId", flipped: 2, total: 2, rate: 1, passed: true },
        primary: { endpoint: "dealtR1", role: "primary", preferred: "higher", rationale: "", pairs: [], n: 2, decisive: 2, pos: 2, neg: 0, zero: 0, mean: 1, median: 1, pOneSided: 0.25, ci: null, favourableToCandidate: true },
        secondary: [],
        verdict: "mechanism-shift",
        favourableToCandidate: true,
        verdictReason: "",
      }],
    })), "utf-8")
    const groups = await loadOpeningProbeGroups([{ label: "g", dir, layer: { layer: "single:hongniu", planId: "aaaa11112222" } }], 0)
    expect(groups[0]?.report).toBeNull()
    expect(groups[0]?.absent).toBe(false)
    expect(groups[0]?.layerMismatch).toEqual({ expected: "single:hongniu", expectedPlanId: "aaaa11112222", actualPlanId: "oldTree00001" })
    expect(countOpeningProbeCandidates(groups)).toBe(0)
    const section = formatOpeningProbeSection(groups)
    expect(section).toContain("the effective opening layer of this group is single:hongniu")
    expect(section).toContain("its candidates are excluded")
    expect(section).not.toContain("chooseActive-1209")
  })

  it("缺文件 ⇒ 不注入（即使给了层期望）；单组无旁档 ⇒ 空串", async () => {
    const dir = await tempRunDir()
    const groups = await loadOpeningProbeGroups([{ label: "g", dir, layer: { layer: "general", planId: "x" } }], 0)
    expect(groups[0]).toMatchObject({ report: null, absent: true, layer: "general" })
    expect(formatOpeningProbeSection(groups)).toBe("")
  })

  it("不传 layer 期望（单树路径）⇒ 段文本不含 Effective layer（旧文本不变）", async () => {
    const dir = await tempRunDir()
    await writeFile(join(dir, openingProbeSidecarNameOf(0)), JSON.stringify(report()), "utf-8")
    const groups = await loadOpeningProbeGroups([{ label: "g", dir }], 0)
    expect(groups[0]?.layer).toBeUndefined()
    expect(formatOpeningProbeSection(groups)).not.toContain("Effective layer")
  })
})

// ── F3：单树也必须校验报告归属（planId = 本轮计划）────────────────────

describe("loadOpeningProbeGroups：单树 planId 闸（错代/错树 sidecar 不得借壳）", () => {
  it("报告 planId 与本轮计划一致 ⇒ 装载；不一致 ⇒ 报告被拒、只降级、零候选", async () => {
    const dir = await tempRunDir()
    await writeFile(join(dir, openingProbeSidecarNameOf(0)), JSON.stringify(report({ candidates: [
      {
        section: "chooseActive",
        label: "chooseActive-1209",
        value: "1209",
        planId: "cand-plan",
        runDir: "runs/cand",
        flipGate: { key: "firstActiveDefId", flipped: 8, total: 8, rate: 1, passed: true },
        primary: { endpoint: "dealtR1", role: "primary", preferred: "higher", rationale: "", pairs: [], n: 0, decisive: 0, pos: 0, neg: 0, zero: 0, mean: null, median: null, pOneSided: 1, ci: null, favourableToCandidate: null },
        secondary: [],
        verdict: "mechanism-shift",
        favourableToCandidate: null,
        verdictReason: "",
      },
    ] as OpeningProbeReport["candidates"] })), "utf-8")
    // 同树 ⇒ 正常装载
    const matching = await loadOpeningProbeGroups([{ label: "g", dir, planId: "0f3167f53340" }], 0)
    expect(matching[0]?.report?.planId).toBe("0f3167f53340")
    expect(countOpeningProbeCandidates(matching)).toBe(1)
    // 错代/错树 ⇒ 拒载（候选不得进证据集合），段里有一行可诊断降级
    const stale = await loadOpeningProbeGroups([{ label: "g", dir, planId: "another-tree" }], 0)
    expect(stale[0]?.report).toBeNull()
    expect(stale[0]?.absent).toBe(false)
    expect(stale[0]?.planIdMismatch).toEqual({ expectedPlanId: "another-tree", actualPlanId: "0f3167f53340" })
    expect(countOpeningProbeCandidates(stale)).toBe(0)
    expect(countDegradedOpeningProbeGroups(stale)).toBe(1)
    const section = formatOpeningProbeSection(stale)
    expect(section).toContain("reports planId 0f3167f53340, but this round's plan is planId another-tree")
    expect(section).toContain("another tree/generation")
    // layer 期望存在时仍走层闸（portfolio 语义不变）
    const layered = await loadOpeningProbeGroups([{ label: "g", dir, layer: { layer: "single:B", planId: "0f3167f53340" } }], 0)
    expect(layered[0]?.report).not.toBeNull()
    const layeredMismatch = await loadOpeningProbeGroups([{ label: "g", dir, layer: { layer: "single:B", planId: "x" } }], 0)
    expect(layeredMismatch[0]?.layerMismatch).toBeDefined()
    expect(layeredMismatch[0]?.planIdMismatch).toBeUndefined()
  })
})
