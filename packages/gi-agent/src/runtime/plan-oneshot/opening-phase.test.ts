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
 * opening-phase 单测（纯函数、零 IO、零对局）：
 *
 * 1. 缺省旧单阶段：无 --phase、无 phase 预注册 ⇒ 零错误、不加任何新约束（默认兼容）；
 * 2. 阶段一致性：CLI `--phase` 与预注册 `phase` 必须逐字相同；
 * 3. 确认期：必须读持久冻结记录；探索实际种子必须与声明完全一致（漏报/伪造都拒）；
 *    确认种子与**实际**探索种子重叠、llmSessions≠0、候选字节冻结后改动都 fail-fast；
 * 4. 探索期：多候选/多轮修订/模型会话不受这些限制，产物标 phase=exploration；
 * 5. 报告记录 phase / llmSessions / frozenCandidateSha256 / 冻结记录 / 种子交集 / not-run。
 */

import { describe, expect, it } from "vitest"
import { deriveGameSeeds } from "@gi-tcg/core"
import type { SeedPoolsV1 } from "./seed-pools.js"
import {
  OPENING_PHASE_NOT_RUN,
  actualExplorationSeedsOf,
  confirmationPhaseArtifactsOf,
  explorationSeedDeclarationErrorsOf,
  extraConfirmationPreregErrorsOf,
  openingPhaseErrorsOf,
  openingPhaseFreezeOrderErrorsOf,
  openingPhaseLineOf,
  openingPhaseLinesOf,
  openingPhaseReportOf,
  parseOpeningPhaseFlag,
  unphasedRunErrorsOf,
  type OpeningPhaseContext,
} from "./opening-phase.js"
import { seedLadderOf, seedOverlapOf } from "./opening-prereg.js"

const RUN_SEEDS = seedLadderOf(971000, 16)
const EXPLORATION_SEEDS = seedLadderOf(970000, 16)
const FROZEN = "a".repeat(64)
const FREEZE_RECORD = {
  file: "output/exp/phase-freeze/A.json",
  sha256: "c".repeat(64),
  frozenAt: "2026-11-03T12:00:00.000Z",
}

function ctx(over: Partial<OpeningPhaseContext> = {}): OpeningPhaseContext {
  return {
    phase: "confirmation",
    stage: "verify",
    preregPhase: "confirmation",
    seedBase: 971000,
    games: 16,
    explorationSeeds: EXPLORATION_SEEDS,
    actualExplorationSeeds: EXPLORATION_SEEDS,
    allActualExplorationSeeds: EXPLORATION_SEEDS,
    frozenCandidateSha256: FROZEN,
    currentCandidateSha256: FROZEN,
    llmSessions: 0,
    freezeRecord: FREEZE_RECORD,
    ...over,
  }
}

describe("seedLadderOf / seedOverlapOf", () => {
  it("阶梯与交集：不相交为空数组，相交升序去重", () => {
    expect(seedLadderOf(970000, 3)).toEqual([970000, 970001, 970002])
    expect(seedOverlapOf([970000, 970015], RUN_SEEDS)).toEqual([])
    expect(seedOverlapOf([1, 2, 3, 3], [3, 4, 2])).toEqual([2, 3])
  })
})

describe("parseOpeningPhaseFlag", () => {
  it("只接受 exploration|confirmation；其他值启动即抛", () => {
    expect(parseOpeningPhaseFlag("exploration")).toBe("exploration")
    expect(parseOpeningPhaseFlag("confirmation")).toBe("confirmation")
    expect(() => parseOpeningPhaseFlag("confirm")).toThrow(/exploration\|confirmation/)
    expect(() => parseOpeningPhaseFlag("")).toThrow(/exploration\|confirmation/)
  })
})

describe("探索产物汇总与声明校验", () => {
  it("actualExplorationSeedsOf 只收 phase=exploration 的产物，去重升序并记来源", () => {
    const actual = actualExplorationSeedsOf([
      { source: "phase-runs/A.1.json", phase: "exploration", seeds: [970002, 970001] },
      { source: "run-state.json#units.A", phase: "exploration", seeds: [970001] },
      { source: "units/A/unit.json", phase: "confirmation", seeds: [999999] },
      { source: "old.json", phase: null, seeds: [888888] },
      { source: "phase-runs/B.1.json", phase: "exploration", unitId: "B", seeds: [970100] },
    ])
    expect(actual.seeds).toEqual([970001, 970002, 970100])
    expect(actual.sources).toEqual(["phase-runs/A.1.json", "run-state.json#units.A", "phase-runs/B.1.json"])
    // 按 unit 过滤：A 只看到 A 的种子；无归属的实验级产物对所有 unit 生效
    expect(actualExplorationSeedsOf([
      { source: "phase-runs/A.1.json", phase: "exploration", unitId: "A", seeds: [970000] },
      { source: "phase-runs/B.1.json", phase: "exploration", unitId: "B", seeds: [970100] },
      { source: "global.json", phase: "exploration", seeds: [1] },
    ], "A").seeds).toEqual([1, 970000])
  })

  it("confirmationPhaseArtifactsOf 筛出确认期产物（用于拒绝冻结晚于确认运行）", () => {
    const started = confirmationPhaseArtifactsOf([
      { source: "phase-runs/A.1.json", phase: "confirmation", seeds: RUN_SEEDS },
      { source: "phase-runs/A.0.json", phase: "exploration", seeds: EXPLORATION_SEEDS },
      { source: "old.json", phase: null },
    ])
    expect(started.map((artifact) => artifact.source)).toEqual(["phase-runs/A.1.json"])
  })

  it("声明必须与实际探索种子双向一致：空对空合法、漏报/伪造都拒", () => {
    expect(explorationSeedDeclarationErrorsOf([], [])).toEqual([])
    expect(explorationSeedDeclarationErrorsOf(EXPLORATION_SEEDS, EXPLORATION_SEEDS)).toEqual([])
    // 实际跑过但声明为空 ⇒ 漏报
    expect(explorationSeedDeclarationErrorsOf([], [970000]).join(" ")).toContain("漏报")
    // 声明少一个 ⇒ 漏报并点名
    const missing = explorationSeedDeclarationErrorsOf(EXPLORATION_SEEDS.slice(1), EXPLORATION_SEEDS)
    expect(missing.join(" ")).toContain("漏报")
    expect(missing.join(" ")).toContain("970000")
    // 声明多一个未实际运行 ⇒ 伪造
    const fabricated = explorationSeedDeclarationErrorsOf([...EXPLORATION_SEEDS, 123456], EXPLORATION_SEEDS)
    expect(fabricated.join(" ")).toContain("未实际运行")
    expect(fabricated.join(" ")).toContain("123456")
    // 实际为空但声明非空 ⇒ 伪造（空数组只在无探索运行记录时允许）
    expect(explorationSeedDeclarationErrorsOf([970000], []).join(" ")).toContain("没有任何探索运行记录")
  })
})

describe("默认兼容（旧单阶段）", () => {
  it("无 --phase、预注册无 phase ⇒ 零错误、报告标 single-stage", () => {
    const legacy = ctx({
      phase: null,
      preregPhase: null,
      explorationSeeds: [],
      actualExplorationSeeds: [],
      allActualExplorationSeeds: [],
      frozenCandidateSha256: null,
      currentCandidateSha256: null,
      freezeRecord: null,
    })
    expect(openingPhaseErrorsOf(legacy)).toEqual([])
    const report = openingPhaseReportOf(legacy)
    expect(report.phase).toBe("single-stage")
    expect(report.llmSessions).toBe(0)
    expect(report.frozenCandidateSha256).toBeNull()
    expect(report.freeze).toBeNull()
    expect(report.seeds).toMatchObject({ run: RUN_SEEDS, exploration: [], confirmation: [], explorationActual: [], overlap: [] })
    expect(report.notRun).toEqual([...OPENING_PHASE_NOT_RUN])
  })

  it("单阶段不接受探索种子；未给 --phase 而预注册声明 phase ⇒ 拒绝", () => {
    expect(openingPhaseErrorsOf(ctx({
      phase: null,
      preregPhase: null,
      explorationSeeds: [970000],
      actualExplorationSeeds: [970000],
      allActualExplorationSeeds: [970000],
      frozenCandidateSha256: null,
      currentCandidateSha256: null,
      freezeRecord: null,
    })).join(" ")).toContain("不接受探索期种子")
    expect(openingPhaseErrorsOf(ctx({
      phase: null,
      preregPhase: "exploration",
      explorationSeeds: [],
      actualExplorationSeeds: [],
      allActualExplorationSeeds: [],
      frozenCandidateSha256: null,
      currentCandidateSha256: null,
      freezeRecord: null,
    })).join(" ")).toContain("未给 --phase")
  })
})

describe("阶段一致性", () => {
  it("两阶段必须与预注册 phase 逐字相同；旧单阶段预注册不能当两阶段用", () => {
    expect(openingPhaseErrorsOf(ctx({ phase: "exploration", preregPhase: null })).join(" ")).toContain("缺 phase 键")
    expect(openingPhaseErrorsOf(ctx({ phase: "exploration", preregPhase: "confirmation" })).join(" ")).toContain("不一致")
    expect(openingPhaseErrorsOf(ctx({ phase: "confirmation", preregPhase: null })).join(" ")).toContain("缺 phase 键")
  })
})

describe("确认期", () => {
  it("冻结记录 + 声明=实际 + 不相交 + 候选未改 + llmSessions=0 ⇒ 零错误", () => {
    expect(openingPhaseErrorsOf(ctx())).toEqual([])
    const report = openingPhaseReportOf(ctx())
    expect(report.phase).toBe("confirmation")
    expect(report.freeze).toEqual(FREEZE_RECORD)
    expect(report.seeds.exploration).toEqual(EXPLORATION_SEEDS)
    expect(report.seeds.explorationActual).toEqual(EXPLORATION_SEEDS)
    expect(report.seeds.confirmation).toEqual(RUN_SEEDS)
    expect(report.seeds.overlap).toEqual([])
  })

  it("缺持久冻结记录 ⇒ fail-fast（只比当前 prereg/config 不算冻结）", () => {
    const errors = openingPhaseErrorsOf(ctx({ freezeRecord: null }))
    expect(errors.join(" ")).toContain("持久冻结记录")
  })

  it("声明漏报/伪造 ⇒ fail-fast；实际种子仍参与重叠判定", () => {
    // 实际探索含 971000，声明却为空：既漏报又与确认种子重叠 ⇒ 两条都报
    const errors = openingPhaseErrorsOf(ctx({
      explorationSeeds: [],
      actualExplorationSeeds: [...EXPLORATION_SEEDS, 971000, 971001],
      allActualExplorationSeeds: [...EXPLORATION_SEEDS, 971000, 971001],
    }))
    const joined = errors.join("\n")
    expect(joined).toContain("漏报")
    expect(joined).toContain("重叠")
    expect(joined).toContain("971000")
    // 声明伪造：声明一个未实际运行的种子
    expect(openingPhaseErrorsOf(ctx({
      explorationSeeds: [...EXPLORATION_SEEDS, 123456],
      actualExplorationSeeds: EXPLORATION_SEEDS,
    })).join(" ")).toContain("未实际运行")
  })

  it("确认种子与探索种子重叠 ⇒ fail-fast 并点名重叠种子", () => {
    const errors = openingPhaseErrorsOf(ctx({
      explorationSeeds: [970000, 971002],
      actualExplorationSeeds: [970000, 971002],
      allActualExplorationSeeds: [970000, 971002],
    }))
    const joined = errors.join("\n")
    expect(joined).toContain("重叠")
    expect(joined).toContain("971002")
    expect(joined).toContain("全新种子阶梯")
  })

  it("llmSessions≠0 ⇒ fail-fast；0 与非整数校验", () => {
    expect(openingPhaseErrorsOf(ctx({ llmSessions: 1 })).join(" ")).toContain("不得调用 LLM")
    expect(openingPhaseErrorsOf(ctx({ llmSessions: 3 })).join(" ")).toContain("llmSessions=3")
    expect(openingPhaseErrorsOf(ctx({ llmSessions: 1.5 })).join(" ")).toContain("非负整数")
    expect(openingPhaseErrorsOf(ctx({ llmSessions: -1 })).join(" ")).toContain("非负整数")
    expect(openingPhaseErrorsOf(ctx({ llmSessions: null }))).toEqual([])
  })

  it("候选字节未冻结 / 冻结后被改 ⇒ fail-fast；读数正向也不放行（判定不看结果）", () => {
    expect(openingPhaseErrorsOf(ctx({ frozenCandidateSha256: null })).join(" ")).toContain("冻结候选字节")
    expect(openingPhaseErrorsOf(ctx({ currentCandidateSha256: null })).join(" ")).toContain("读不出当前候选字节")
    const changed = openingPhaseErrorsOf(ctx({ currentCandidateSha256: "b".repeat(64) }))
    expect(changed.join(" ")).toContain("冻结后被改动")
    expect(changed.join(" ")).toContain("不得回头改候选")
    expect(changed.join(" ")).toContain("新开预注册")
    expect(changed).toEqual(openingPhaseErrorsOf(ctx({ currentCandidateSha256: "b".repeat(64) })))
  })

  it("--stage=freeze（改候选）在确认期直接拒绝", () => {
    expect(openingPhaseErrorsOf(ctx({ stage: "freeze" })).join(" ")).toContain("确认期不得回头改候选")
    expect(openingPhaseErrorsOf(ctx({
      phase: "exploration",
      stage: "freeze",
      preregPhase: "exploration",
      explorationSeeds: [],
      actualExplorationSeeds: [],
      allActualExplorationSeeds: [],
      frozenCandidateSha256: null,
      currentCandidateSha256: null,
      freezeRecord: null,
    }))).toEqual([])
  })
})

describe("探索期", () => {
  it("允许多候选/多轮修订/模型会话；候选字节不要求本轮冻结", () => {
    const exploration = ctx({
      phase: "exploration",
      preregPhase: "exploration",
      explorationSeeds: [],
      actualExplorationSeeds: RUN_SEEDS,
      allActualExplorationSeeds: RUN_SEEDS,
      frozenCandidateSha256: null,
      currentCandidateSha256: null,
      freezeRecord: null,
      llmSessions: 4,
    })
    expect(openingPhaseErrorsOf(exploration)).toEqual([])
    const report = openingPhaseReportOf(exploration)
    expect(report.phase).toBe("exploration")
    expect(report.llmSessions).toBe(4)
    expect(report.seeds.exploration).toEqual(RUN_SEEDS)
    expect(report.seeds.explorationActual).toEqual(RUN_SEEDS)
    expect(report.seeds.confirmation).toEqual([])
    expect(report.seeds.overlap).toEqual([])
  })
})

describe("冻结顺序纪律（不依赖 --phase）", () => {
  it("无确认期产物、无冻结记录 ⇒ 零错误（不带 --phase 也允许正常冻结）", () => {
    expect(openingPhaseFreezeOrderErrorsOf({ startedArtifacts: [], freezeRecordExists: false })).toEqual([])
    expect(openingPhaseFreezeOrderErrorsOf({})).toEqual([])
  })

  it("已存在确认运行产物 ⇒ 拒绝冻结并点名来源（冻结晚于确认运行）", () => {
    const errors = openingPhaseFreezeOrderErrorsOf({
      startedArtifacts: [{ source: "phase-runs/A.confirmation.json", phase: "confirmation" }],
      freezeRecordExists: false,
    })
    expect(errors.join(" ")).toContain("拒绝冻结")
    expect(errors.join(" ")).toContain("早于确认")
    expect(errors.join(" ")).toContain("phase-runs/A.confirmation.json")
  })

  it("已存在持久冻结记录 ⇒ 拒绝再次冻结（不可覆盖；确认预注册已提交）", () => {
    const errors = openingPhaseFreezeOrderErrorsOf({ startedArtifacts: [], freezeRecordExists: true })
    expect(errors.join(" ")).toContain("不可覆盖")
    expect(errors.join(" ")).toContain("新开阶段")
  })

  it("已存在额外的 confirmation 预注册（配置指定之外）⇒ 拒绝冻结；配置指定的那份不算额外", () => {
    const errors = extraConfirmationPreregErrorsOf([
      { source: "prereg/A.json", phase: "confirmation", configured: true },
      { source: "prereg/A.reconfirmation.json", phase: "confirmation", configured: false },
      { source: "prereg/A.exploration.json", phase: "exploration", configured: false },
    ])
    expect(errors).toHaveLength(1)
    expect(errors.join(" ")).toContain("额外的 confirmation 预注册")
    expect(errors.join(" ")).toContain("A.reconfirmation.json")
    expect(extraConfirmationPreregErrorsOf([
      { source: "prereg/A.json", phase: "confirmation", configured: true },
      { source: "prereg/A.exploration.json", phase: "exploration", configured: false },
    ])).toEqual([])
  })

  it("只有探索期产物 ⇒ 不阻止冻结（探索可以在冻结之前）", () => {
    expect(openingPhaseFreezeOrderErrorsOf({
      startedArtifacts: confirmationPhaseArtifactsOf([
        { source: "phase-runs/A.exploration.json", phase: "exploration", seeds: [970000] },
      ]),
      freezeRecordExists: false,
    })).toEqual([])
  })
})

describe("未标 phase 的旧运行（保守规则）", () => {
  it("legacy evidence/unit/probe/run-state 任一存在 ⇒ 拒绝；显式 exploration/confirmation 不算", () => {
    const errors = unphasedRunErrorsOf([
      { source: "units/A/evidence/attempt-1", phase: null, unitId: "A", kind: "evidence" },
      { source: "units/B/evidence/attempt-1", phase: null, unitId: "B", kind: "evidence" },
      { source: "units/A/unit.json", phase: "single-stage", unitId: "A", kind: "unit", seeds: [970000] },
      { source: "run-state.json", phase: null, kind: "run-state" },
      { source: "units/A/exploration/evidence/attempt-1", phase: "exploration", unitId: "A", kind: "evidence" },
      { source: "phase-runs/A.x.json", phase: "exploration", unitId: "A", kind: "marker", seeds: [970000] },
    ])
    const joined = errors.join("\n")
    expect(joined).toContain("未标 phase 的旧运行产物")
    expect(joined).toContain("units/A/evidence/attempt-1")
    expect(joined).toContain("units/B/evidence/attempt-1")
    expect(joined).toContain("units/A/unit.json")
    expect(joined).toContain("run-state.json")
    expect(joined).not.toContain("units/A/exploration/evidence")
    expect(joined).not.toContain("phase-runs/A.x.json")
  })

  it("无历史产物 ⇒ 零错误（真正无历史的 confirmation 仍可用）", () => {
    expect(unphasedRunErrorsOf([])).toEqual([])
    expect(unphasedRunErrorsOf([
      { source: "phase-runs/A.x.json", phase: "exploration", unitId: "A", kind: "marker", seeds: [970000] },
      { source: "phase-runs/B.y.json", phase: "exploration", unitId: "B", kind: "marker", seeds: [970100] },
      { source: "units/A/exploration/unit.json", phase: "exploration", unitId: "A", kind: "unit", seeds: [970000] },
    ])).toEqual([])
  })

  it("确认期自身产物（phase=confirmation）不触发旧运行拒绝", () => {
    expect(unphasedRunErrorsOf([
      { source: "phase-runs/A.conf.json", phase: "confirmation", unitId: "A", kind: "marker", seeds: [971000] },
      { source: "units/A/confirmation/unit.json", phase: "confirmation", unitId: "A", kind: "unit", seeds: [971000] },
    ])).toEqual([])
  })
})

describe("报告渲染", () => {
  it("一行含 phase / llmSessions / frozenCandidate / 冻结记录 / 种子交集 / not-run", () => {
    const line = openingPhaseLineOf(openingPhaseReportOf(ctx()))
    expect(line).toContain("phase=confirmation")
    expect(line).toContain("llmSessions=0")
    expect(line).toContain("frozenCandidate=sha256 aaaaaaaaaaaaaaaa")
    expect(line).toContain("freezeRecord=output/exp/phase-freeze/A.json")
    expect(line).toContain("frozenAt 2026-11-03T12:00:00.000Z")
    expect(line).toContain("actual exploration seeds")
    expect(line).toContain("seed overlap none")
    expect(line).toContain(`not-run here: ${OPENING_PHASE_NOT_RUN.join(",")}`)
    const lines = openingPhaseLinesOf(openingPhaseReportOf(ctx()))
    expect(lines.join("\n")).toContain("确认期不得改候选")
    expect(lines.join("\n")).toContain("reflect / heldout 属于后续阶段")
  })

  it("探索期渲染说明多候选/多轮修订；单阶段渲染不含确认期纪律", () => {
    const explorationLines = openingPhaseLinesOf(openingPhaseReportOf(ctx({
      phase: "exploration",
      preregPhase: "exploration",
      explorationSeeds: [],
      actualExplorationSeeds: [],
      allActualExplorationSeeds: [],
      frozenCandidateSha256: null,
      currentCandidateSha256: null,
      freezeRecord: null,
    })))
    expect(explorationLines.join("\n")).toContain("多候选")
    const legacyLines = openingPhaseLinesOf(openingPhaseReportOf(ctx({
      phase: null,
      preregPhase: null,
      explorationSeeds: [],
      actualExplorationSeeds: [],
      allActualExplorationSeeds: [],
      frozenCandidateSha256: null,
      currentCandidateSha256: null,
      freezeRecord: null,
    })))
    expect(legacyLines.join("\n")).not.toContain("确认期不得改候选")
  })
})

describe("seed-pools 启用时的预留审计（实际调用，不是只导出）", () => {
  const RUN_SEED = 971000
  const seedPools: SeedPoolsV1 = {
    schema: "seed-pools/1",
    deriveVersion: 1,
    frozenAt: "2026-11-03T00:00:00.000Z",
    pools: [
      {
        id: "E1",
        role: "evidence",
        round: 1,
        rawSeeds: [RUN_SEED],
        derivedSeeds: [deriveGameSeeds(RUN_SEED)],
        visibleArtifacts: [],
      },
    ],
    rotation: [],
  }

  it("确认阶梯与池 raw seed 重叠 ⇒ openingPhaseErrorsOf 直接报错", () => {
    const errors = openingPhaseErrorsOf(ctx({ seedPools }))
    expect(errors.join("\n")).toMatch(/预留种子冲突/)
    expect(errors.join("\n")).toMatch(/opening-phase:confirmation:run/)
    expect(errors.join("\n")).toMatch(/E1/)
  })

  it("旧输入不传 seedPools ⇒ 不加预留审计", () => {
    const errors = openingPhaseErrorsOf(ctx())
    expect(errors.join("\n")).not.toMatch(/预留种子冲突/)
  })
})
