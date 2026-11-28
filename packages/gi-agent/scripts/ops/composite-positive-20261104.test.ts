// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * composite-positive 编排器单测（D2 + C_min 物化逻辑）：
 * - D2：probe argv 必须把 `--sidecar` 指向 reflect 会扫描的证据目录；
 *   把 probe 报告写到该路径后，`loadOpeningProbeGroups` 能装载、`openingCandidatesOf`
 *   能带出 `frozenPlan.diff`（D3 的输入）；
 * - 基线重寻址只改 planId、内容不变；候选由 ops 派生后 planId 可复现；
 * - 真实 config/ops/base 存在时（output/ 本地产物），dry-run materialize 只打印、不写盘。
 */

import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import {
  absOf,
  buildCandidatePlan,
  materialize,
  parseCompositePositiveConfig,
  parseArgs,
  probeArgvOf,
  probeSidecarPathOf,
  readdressBasePlan,
  type CompositePositiveConfig,
} from "./composite-positive-20261104.js"
import { loadOpeningProbeGroups } from "../../src/runtime/plan-oneshot/cli/opening-probe-section.js"
import { openingCandidatesOf } from "../../src/runtime/plan-oneshot/cli/route-audit-evidence.js"
import { computePlanId } from "../../src/runtime/plan-oneshot/validate.js"
import type { GamePlanV1 } from "../../src/runtime/plan-oneshot/game-plan-v1.js"
import { planContentDiffOf } from "../../src/runtime/plan-oneshot/plan-diff.js"
import { OPENING_PROBE_GUARDS, type OpeningProbeReport } from "../../src/runtime/plan-oneshot/opening-probe.js"

const REAL_CONFIG = "output/composite-positive-20261104/config.json"
const realArtifactsPresent = existsSync(absOf(REAL_CONFIG))

function basePlanOf(over: Record<string, unknown> = {}): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "staleplanid1",
    parentPlanId: null,
    createdAt: "2026-09-14T00:00:00.000Z",
    author: { kind: "reflect", model: "test" },
    context: { deckCode: "AZBR2RgNFrCw8lEPCUBw9JcPE1AR9jEQFTFxO1cTGbExDJMQDMFgDcYQDNGgEMoRDQAA", opponent: { kind: "unknown_deck" }, gameVersion: "v4.8.0" },
    predictions: { winRateEstimate: 0.5, expectedRounds: 7, confidence: 0.4, keyThreats: ["a"] },
    opening: { chooseActive: [{ characterDefId: 1305, reason: "open" }], mulligan: [], reroll: [] },
    phases: [],
    rules: [{ priority: 2, when: [{ field: "round", op: ">=", value: 1 }], then: { action_case: "useSkill", skill_type: "burst" }, reason: "burst" }],
    fallback: { policy: "conservative" },
    ...over,
  } as unknown as GamePlanV1
}

function configOf(over: Partial<CompositePositiveConfig> = {}): CompositePositiveConfig {
  return {
    schema: "composite-positive/1",
    experimentId: "unit-test",
    outputRoot: "output/unit-test",
    unitId: "C",
    section: "chooseActive",
    candidateDefId: 1209,
    gameVersion: "v4.8.0",
    sourceBasePlanFile: "output/source.json",
    basePlanFile: "output/unit-test/base.json",
    opsFile: "output/unit-test/ops.json",
    frozenPlanFile: "output/unit-test/frozen.json",
    freezeFile: "output/unit-test/freeze.json",
    preregFile: "output/unit-test/prereg.json",
    phaseFreezeFile: "output/unit-test/phase-freeze.json",
    evidenceDir: "output/unit-test/units/C/evidence/attempt-1",
    probeOutDir: "output/unit-test/units/C/probe",
    reflectOutFile: "output/unit-test/units/C/reflect/C.json",
    deckCode: "AZBR2RgNFrCw8lEPCUBw9JcPE1AR9jEQFTFxO1cTGbExDJMQDMFgDcYQDNGgEMoRDQAA",
    opponent: { id: "A-r0", planFile: "output/opp.json", planId: "dd4e7337bba8", deckCode: "FZD" },
    seedBase: 972000,
    games: 16,
    alpha: 0.05,
    frozenAt: "2026-11-04T00:00:00.000Z",
    heldout: { seedBase: 972100, gamesPerOpponent: 100, opponents: [
      { id: "A-r0", planFile: "output/a.json", planId: "dd4e7337bba8", deckCode: "FZD" },
      { id: "o1", planFile: "output/o1.json", planId: "af4c6f14aaac", deckCode: "ATCQ" },
      { id: "o2", planFile: "output/o2.json", planId: "aa68cb9b0aad", deckCode: "E2Hx" },
    ] },
    ...over,
  }
}

describe("parseCompositePositiveConfig / parseArgs", () => {
  it("缺字段 ⇒ 列出错误；完整对象 ⇒ 解析成功", () => {
    expect(parseCompositePositiveConfig({}).config).toBeNull()
    const parsed = parseCompositePositiveConfig(JSON.parse(JSON.stringify(configOf())) as unknown)
    expect(parsed.errors).toEqual([])
    expect(parsed.config?.unitId).toBe("C")
  })

  it("--stage 只接受 materialize|verify；verify 需要 --dry-run（CLI 层）", () => {
    expect(parseArgs(["--stage=materialize", "--dry-run"]).stage).toBe("materialize")
    expect(parseArgs(["--stage=verify", "--dry-run"]).dryRun).toBe(true)
    expect(() => parseArgs(["--stage=run"])).toThrow(/materialize\|verify/)
  })
})

describe("readdressBasePlan / buildCandidatePlan", () => {
  it("重寻址只改 planId：内容叶级 diff 仅 planId，同时内容寻址 id 一致", () => {
    const source = basePlanOf()
    const computed = computePlanId(source)
    const readdressed = readdressBasePlan(source)
    expect(computed).toBe(computePlanId(source))
    expect(readdressed.changed).toBe(true)
    expect(readdressed.plan.planId).toBe(computePlanId(readdressed.plan))
    expect(planContentDiffOf(source, readdressed.plan).map((entry) => entry.path)).toEqual(["planId"])
  })

  it("ops → 候选：planId 可复现、parent 指向重寻址 base", () => {
    const readdressed = readdressBasePlan(basePlanOf())
    const ops = [
      { op: "revise_opening", section: "chooseActive", entries: [{ characterDefId: 1209, reason: "yelan" }], reason: "open Yelan" },
      { op: "add", scope: "global", position: "end", when: [{ field: "round", op: ">=", value: 2 }], then: { action_case: "switchActive", target: 1111 }, reason: "switch" },
    ]
    const built = buildCandidatePlan(readdressed.plan, ops, "2026-11-04T00:00:00.000Z")
    expect(built.plan.planId).toBe(computePlanId(built.plan))
    expect(built.plan.parentPlanId).toBe(readdressed.plan.planId)
    // 再跑一次同 ops ⇒ 同 planId（确定性派生）
    const again = buildCandidatePlan(readdressed.plan, ops, "2026-11-05T00:00:00.000Z")
    expect(again.plan.planId).toBe(built.plan.planId)
  })
})

describe("D2：probe 把旁档写进 reflect 会读取的证据目录", () => {
  it("probe argv 带 --sidecar = <evidenceDir>/plan.side0.opening-probe.json；装载后候选带 frozenPlan.diff", async () => {
    const config = configOf()
    expect(probeSidecarPathOf(config)).toBe(`${config.evidenceDir}/plan.side0.opening-probe.json`)
    const argv = probeArgvOf(config)
    const sidecarIndex = argv.indexOf("--sidecar")
    expect(sidecarIndex).toBeGreaterThan(-1)
    expect(argv[sidecarIndex + 1]).toBe(absOf(probeSidecarPathOf(config)))

    const dir = mkdtempSync(join(tmpdir(), "composite-positive-"))
    const report: OpeningProbeReport = {
      version: "OpeningProbeV1",
      runDir: "evidence",
      side: 0,
      planFile: "base.json",
      planId: "1cf5ca81b290",
      gameVersion: "v4.8.0",
      seedBase: 972000,
      games: 16,
      seeds: [972000],
      baselineSource: "fresh-arm",
      sections: ["chooseActive"],
      currentOpening: { chooseActiveDefIds: [1209], mulliganRuleCount: 0, reroll: null },
      baseline: { profile: { games: 1, wins: 0, losses: 1, rows: [], cohorts: [], bases: [] }, coverage: [] },
      candidates: [{
        section: "chooseActive",
        label: "frozen-C",
        value: "1209",
        planId: "e8eb11afd299",
        runDir: "probe",
        flipGate: { key: "firstActiveDefId", flipped: 16, total: 16, rate: 1, passed: true },
        primary: { endpoint: "dealtThroughR3", role: "primary", preferred: "higher", rationale: "r", pairs: [], n: 16, decisive: 14, pos: 12, neg: 2, zero: 2, mean: 2.3, median: 2, pOneSided: 0.0065, ci: null, favourableToCandidate: true },
        secondary: [],
        verdict: "mechanism-flag",
        favourableToCandidate: true,
        verdictReason: "ok",
        frozenPlan: {
          file: "frozen/C.json",
          sha256: "a".repeat(64),
          planId: "e8eb11afd299",
          parentPlanId: "1cf5ca81b290",
          diff: [{ path: "opening.chooseActive[0].characterDefId", before: 1305, after: 1209 }],
          diffSummary: { opening: 1, rules: 2 },
        },
      }],
      endpointsTested: 1,
      alpha: 0.05,
      alphaAdjusted: 0.05 / 3,
      strengthReadout: { endpoint: "winner", n: 1, meanHalfScore: 0, sd: 0.7, mde80HalfScore: 1.4 },
      guards: OPENING_PROBE_GUARDS,
      warnings: [],
    }
    writeFileSync(join(dir, "plan.side0.opening-probe.json"), JSON.stringify(report), "utf-8")
    const groups = await loadOpeningProbeGroups([{ label: "C", dir, planId: "1cf5ca81b290" }], 0)
    expect(groups[0]?.report?.planId).toBe("1cf5ca81b290")
    const [candidate] = openingCandidatesOf(groups[0])
    expect(candidate?.candidateSource).toBe("frozen-composite-plan")
    expect(candidate?.frozenPlan?.diff).toEqual([{ path: "opening.chooseActive[0].characterDefId", before: 1305, after: 1209 }])
  })
})

describe.skipIf(!realArtifactsPresent)("真实物化产物：dry-run 只打印、不写盘", () => {
  it("materialize --dry-run 返回写入计划但 written 为空；verify 读取的真实 config 结构合法", () => {
    const raw = JSON.parse(readFileSync(absOf(REAL_CONFIG), "utf-8")) as unknown
    const parsed = parseCompositePositiveConfig(raw)
    expect(parsed.errors).toEqual([])
    const config = parsed.config!
    const before = readFileSync(absOf(config.frozenPlanFile), "utf-8")
    const result = materialize(config, { dryRun: true })
    expect(result.errors).toEqual([])
    expect(result.written).toEqual([])
    expect(result.lines.join("\n")).toContain("[dry-run] would write")
    // dry-run 不得改动已物化产物
    expect(readFileSync(absOf(config.frozenPlanFile), "utf-8")).toBe(before)
  }, 120_000)
})
