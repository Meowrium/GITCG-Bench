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
 * experiment-run-report 单测（纯函数、零 IO、零对局）：
 *
 * 1. 三态：not-run / negative / positive；缺 status 的 unit 被 schema 拒绝；
 * 2. 四分块 paper / modelClaim / mechanism / strength 逐块渲染；空块被拒绝（不删行）；
 * 3. 机制读数不是强度：mechanism 明写口径，strength 未测写 not measured（不写 0 胜）；
 * 4. 旧 v1 报告只读映射：全部 unit 落到三态之一、文件字节不改；
 * 5. 合并保留本次没再跑的旧 unit 行；旧 v1 文件不被覆盖（v2 写旁档）。
 */

import { existsSync, readFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import {
  RUN_REPORT_BLOCK_RULES,
  RUN_REPORT_V1_SCHEMAS,
  RUN_REPORT_V2_FILE,
  RUN_REPORT_V2_LEGACY_SIDE_FILE,
  RUN_REPORT_V2_SCHEMA,
  RUN_REPORT_V2_COMPAT,
  legacyReportStatusesOf,
  legacyUnitGamesOf,
  legacyUnitStatusOf,
  mergeRunReportUnitsOf,
  parseExperimentRunReportV2,
  renderRunReportMarkdownV2,
  runReportUnitOf,
  runReportWriteTargetOf,
  unitStatusOfProbe,
  type ExperimentRunReportV2,
  type RunReportUnitV2,
  type UnitProbeReadingInput,
  type UnitReportInput,
} from "./experiment-run-report.js"

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, "../../../../..")

function probe(over: Partial<UnitProbeReadingInput> = {}): UnitProbeReadingInput {
  return {
    reportFile: "units/A/opening-probe/attempt-1/opening-probe.json",
    games: 16,
    verdict: "mechanism-shift",
    flipGate: { key: "firstActiveDefId", flipped: 16, total: 16, passed: true },
    favourableToCandidate: true,
    gatePassed: true,
    verdictReason: "primary endpoint moved in the preferred direction",
    primary: { endpoint: "dealtThroughR3", n: 16, deltaMean: 1.5, pOneSided: 0.02 },
    secondary: [{ endpoint: "dealtR1", n: 16, deltaMean: 0.25 }],
    ...over,
  }
}

function unitInput(over: Partial<UnitReportInput> = {}): UnitReportInput {
  return {
    unitId: "A",
    tier: "T1",
    probe: probe(),
    heldout: null,
    crossModel: null,
    paper: ["人类假设：2203 开局、T2 换 1104 施放 E", "主端点 dealtThroughR3（higher）"],
    modelClaim: ["draftModel=deepseek-flash", "reasoning: draft/A.json.reasoning.jsonl"],
    sources: { probe: "units/A/opening-probe/attempt-1/opening-probe.json" },
    expectedGames: 16,
    ...over,
  }
}

function reportOf(units: RunReportUnitV2[]): ExperimentRunReportV2 {
  return {
    schema: RUN_REPORT_V2_SCHEMA,
    schemaVersion: 2,
    experimentId: "route-opening-test-20261103",
    generatedAt: "2026-11-04T00:00:00.000Z",
    compat: RUN_REPORT_V2_COMPAT,
    tier: null,
    units,
  }
}

describe("三态与 schema", () => {
  it("正/负/未跑各自可判，not-run 只在 0 局时成立", () => {
    expect(unitStatusOfProbe({ probe: probe() }).status).toBe("positive")
    expect(unitStatusOfProbe({ probe: probe({ gatePassed: false }) }).status).toBe("negative")
    const notRun = unitStatusOfProbe({ probe: null })
    expect(notRun.status).toBe("not-run")
    expect(notRun.reason).toContain("不是零胜")
    expect(unitStatusOfProbe({ probe: probe({ games: 0 }) }).status).toBe("not-run")
    expect(unitStatusOfProbe({ probe: probe(), positiveRewriteVerified: true }).status).toBe("positive")
  })

  it("positive 要求样本达到预期：gate 通过但只跑 8 局 → negative（不是 positive，也不是 not-run）", () => {
    const short = unitStatusOfProbe({ probe: probe({ games: 8 }), expectedGames: 16 })
    expect(short.status).toBe("negative")
    expect(short.reason).toContain("未达预注册样本")
    expect(short.reason).toContain("8")
    expect(short.reason).toContain("16")
    expect(short.reason).toContain("不等同于零胜")
    expect(unitStatusOfProbe({ probe: probe({ games: 16 }), expectedGames: 16 }).status).toBe("positive")
    // 缺省不校验样本（旧调用兼容）
    expect(unitStatusOfProbe({ probe: probe({ games: 8 }) }).status).toBe("positive")
  })

  it("缺 status 的 unit 被拒绝（P2-10 验收）", () => {
    const report = reportOf([runReportUnitOf(unitInput())])
    const raw = JSON.parse(JSON.stringify(report)) as Record<string, unknown>
    const units = raw.units as Record<string, unknown>[]
    delete units[0]!.status
    const parsed = parseExperimentRunReportV2(raw)
    expect(parsed.report).toBeNull()
    expect(parsed.errors.join("\n")).toContain("缺 status")
  })

  it("合法报告可往返解析；空块被拒绝", () => {
    const report = reportOf([runReportUnitOf(unitInput())])
    expect(parseExperimentRunReportV2(report).errors).toEqual([])
    const raw = JSON.parse(JSON.stringify(report)) as Record<string, unknown>
    const units = raw.units as Record<string, unknown>[]
    ;(units[0]!.blocks as Record<string, unknown>).strength = []
    const parsed = parseExperimentRunReportV2(raw)
    expect(parsed.report).toBeNull()
    expect(parsed.errors.join("\n")).toContain("不能为空")
  })
})

describe("四分块与渲染", () => {
  it("机制读数明写「不是强度」；强度未测写 not measured（不是 0 胜）", () => {
    const unit = runReportUnitOf(unitInput())
    expect(unit.blocks.paper.length).toBeGreaterThan(0)
    expect(unit.blocks.modelClaim.length).toBeGreaterThan(0)
    expect(unit.blocks.mechanism.join("\n")).toContain(RUN_REPORT_BLOCK_RULES.mechanism)
    expect(unit.blocks.mechanism.join("\n")).toContain("flip-gate[firstActiveDefId]: 16/16")
    expect(unit.blocks.strength.join("\n")).toContain("not measured")
    expect(unit.blocks.strength.join("\n")).not.toContain("0/")
  })

  it("held-out 与跨模型臂进 strength 分块（逐对手列出，不合并成单一口径）", () => {
    const unit = runReportUnitOf(unitInput({
      heldout: {
        gamesPerOpponent: 100,
        opponents: [
          { id: "O1", games: 100, wins: 61 },
          { id: "O2", games: 100, wins: 55 },
          { id: "O3", games: 100, wins: 48 },
        ],
      },
      crossModel: [{ model: "model-b", planId: "abc123", games: 300, wins: 160, tokensPerArm: 400_000 }],
    }))
    const strength = unit.blocks.strength.join("\n")
    expect(strength).toContain("held-out n=300")
    expect(strength).toContain("O1 61/100")
    expect(strength).toContain("逐对手")
    expect(strength).toContain("model-b")
    expect(strength).toContain("400000")
  })

  it("not-run unit 的 strength 写 not measured，机制块写明未运行", () => {
    const unit = runReportUnitOf(unitInput({ probe: null }))
    expect(unit.status).toBe("not-run")
    expect(unit.blocks.mechanism.join("\n")).toContain("未运行")
    expect(unit.blocks.strength.join("\n")).toContain("不把未运行当零胜")
  })

  it("Markdown 逐块渲染：每个 unit 四个块标题 + 三态理由", () => {
    const markdown = renderRunReportMarkdownV2(reportOf([
      runReportUnitOf(unitInput()),
      runReportUnitOf(unitInput({ unitId: "B", probe: null })),
    ]))
    expect(markdown).toContain("## Unit A — status: positive")
    expect(markdown).toContain("## Unit B — status: not-run")
    for (const title of ["paper（纸面理由）", "modelClaim（模型自述）", "mechanism（机制读数，不是强度）", "strength（强度证据）"]) {
      expect(markdown).toContain(`### ${title}`)
    }
    expect(markdown).toContain("机制读数不是强度")
    expect(markdown).toContain("负结果与 not-run")
  })
})

describe("旧 v1 只读映射（旧报告不改写）", () => {
  const v1Negative = {
    unitId: "A",
    evidence: { games: 16, wins: 11, losses: 5, draws: 0 },
    probe: { pairedN: 16, flipGate: { flipped: 16, total: 16, passed: true } },
    gate: { passed: false, reason: "not qualified: no reflect, no held-out" },
    reflect: "not-run",
    heldout: "not-run",
  }

  it("跑过对局但未正向 → negative，理由带局数且写明负结果保留", () => {
    const mapped = legacyUnitStatusOf(v1Negative)
    expect(mapped.status).toBe("negative")
    expect(mapped.reason).toContain("16 局")
    expect(mapped.reason).toContain("不因重跑删除")
  })

  it("只认候选读数：evidence 16 局 + 候选 0 → not-run；seeds 16 + 候选 0 → not-run", () => {
    // evidence 是基线证据臂，不是候选臂；候选缺失或 0 局时不能当"跑过"
    const evidenceOnly = {
      unitId: "E",
      evidence: { games: 16, wins: 8, losses: 8, draws: 0 },
      seeds: Array.from({ length: 16 }, (_, i) => 970000 + i),
      candidateArm: { games: 0 },
      probe: { pairedN: 0 },
      gate: { passed: false },
      reflect: "not-run",
      heldout: "not-run",
    }
    expect(legacyUnitGamesOf(evidenceOnly)).toBe(0)
    expect(legacyUnitStatusOf(evidenceOnly).status).toBe("not-run")
    const seedsOnly = {
      unitId: "S",
      seeds: Array.from({ length: 16 }, (_, i) => 971000 + i),
      gate: { passed: false },
      reflect: "not-run",
      heldout: "not-run",
    }
    expect(legacyUnitGamesOf(seedsOnly)).toBe(0)
    expect(legacyUnitStatusOf(seedsOnly).status).toBe("not-run")
    // 候选读数存在才算跑过
    expect(legacyUnitGamesOf({ unitId: "C", evidence: { games: 16 }, candidateArm: { games: 16 } })).toBe(16)
    expect(legacyUnitStatusOf({ unitId: "C", evidence: { games: 16 }, candidateArm: { games: 16 }, gate: { passed: false }, reflect: "not-run", heldout: "not-run" }).status).toBe("negative")
    expect(legacyUnitGamesOf({ unitId: "P", probe: { flipGate: { flipped: 16, total: 16, passed: true } } })).toBe(16)
  })

  it("positiveRewriteVerified=true → positive；无任何候选读数 → not-run", () => {
    expect(legacyUnitStatusOf({ ...v1Negative, positiveRewriteVerified: true }).status).toBe("positive")
    expect(legacyUnitStatusOf({ unitId: "C", gate: { passed: false }, reflect: "not-run", heldout: "not-run" }).status).toBe("not-run")
    expect(legacyUnitGamesOf({ unitId: "C" })).toBe(0)
  })

  it("整份 v1 报告：全部 unit 映射到三态之一", () => {
    const mapped = legacyReportStatusesOf({
      schema: RUN_REPORT_V1_SCHEMAS[0],
      units: [v1Negative, { ...v1Negative, unitId: "B", candidateArm: { games: 16 } }],
    })
    expect(mapped.errors).toEqual([])
    expect(mapped.statuses.map((entry) => entry.status)).toEqual(["negative", "negative"])
  })

  for (const [label, file] of [
    ["human-hypotheses", "packages/gi-agent/output/route-opening-human-hypotheses-20261103/RUN-REPORT.json"],
    ["composite", "packages/gi-agent/output/route-opening-composite-human-20261103/RUN-REPORT.json"],
  ] as const) {
    it.skipIf(!existsSync(resolve(REPO, file)))(`既有 v1 报告（${label}）回填映射且文件字节不改`, () => {
      const path = resolve(REPO, file)
      const before = readFileSync(path)
      const raw = JSON.parse(before.toString("utf8")) as unknown
      const mapped = legacyReportStatusesOf(raw)
      expect(mapped.errors).toEqual([])
      expect(mapped.statuses.length).toBeGreaterThan(0)
      for (const entry of mapped.statuses) {
        expect(["not-run", "negative", "positive"]).toContain(entry.status)
        expect(entry.reason.length).toBeGreaterThan(0)
      }
      // 只读映射不得改写旧产物
      expect(readFileSync(path).equals(before)).toBe(true)
    })
  }
})

describe("落点与合并（负结果/not-run 不删行）", () => {
  it("旧 v1 占用 RUN-REPORT.json 时 v2 写旁档，旧文件不改", () => {
    expect(runReportWriteTargetOf(null).file).toBe(RUN_REPORT_V2_FILE)
    expect(runReportWriteTargetOf(null).overwrites).toBe(false)
    expect(runReportWriteTargetOf(RUN_REPORT_V2_SCHEMA).overwrites).toBe(true)
    for (const v1 of RUN_REPORT_V1_SCHEMAS) {
      const target = runReportWriteTargetOf(v1)
      expect(target.file).toBe(RUN_REPORT_V2_LEGACY_SIDE_FILE)
      expect(target.overwrites).toBe(false)
      expect(target.note).toContain("不改")
    }
    expect(runReportWriteTargetOf("unknown/9").file).toBe(RUN_REPORT_V2_LEGACY_SIDE_FILE)
  })

  it("合并保留没有重跑的旧 unit 行", () => {
    const previous = [runReportUnitOf(unitInput({ unitId: "B", probe: probe({ gatePassed: false }) }))]
    const next = [runReportUnitOf(unitInput({ unitId: "A" }))]
    const merged = mergeRunReportUnitsOf(previous, next)
    expect(merged.map((unit) => unit.unitId)).toEqual(["A", "B"])
    expect(merged[1]?.status).toBe("negative")
    const replaced = mergeRunReportUnitsOf([runReportUnitOf(unitInput())], [runReportUnitOf(unitInput({ probe: null }))])
    expect(replaced).toHaveLength(1)
    expect(replaced[0]?.status).toBe("not-run")
  })
})
