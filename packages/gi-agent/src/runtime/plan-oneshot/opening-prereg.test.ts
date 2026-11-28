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
 * opening-prereg 单测：预注册文件形态校验 + 与本次 run 的身份比对。
 *
 * 纪律类断言（本文件是"端点/候选/种子在看结果之前冻结"的可执行证据）：
 * - schema / 端点闭集 / 主次互斥 / 候选节一致性 / 数值范围 都必须拦；
 * - 任何身份不符（planId / opponentPlanId / gameVersion / seedBase / games / alpha /
 *   candidateArmGames / reuseBaseline / maxCandidates）都必须报错，不降级；
 * - 全部匹配时零错误（可开跑）。
 */

import { describe, expect, it } from "vitest"
import {
  OPENING_PREREG_SCHEMA,
  OPENING_SEED_CRN_NOTE,
  parseOpeningProbePrereg,
  preregRunMismatchErrorsOf,
  preregThresholdOf,
  seedLadderAuditOf,
  seedLadderOf,
  seedOverlapOf,
  type OpeningProbePreregV1,
} from "./opening-prereg.js"

function validPrereg(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: OPENING_PREREG_SCHEMA,
    experimentId: "route-opening-human-hypotheses-20261103",
    unitId: "A",
    section: "chooseActive",
    primary: {
      endpoint: "dealtThroughR3",
      preferred: "higher",
      rationale: "cumulative damage dealt through round 3: the T2/T3 hypothesis is about total damage, not round-1 output",
    },
    secondary: [
      { endpoint: "dealtR1", preferred: "higher", rationale: "kept only as a secondary column" },
      { endpoint: "chongyunEInR2", preferred: "higher", rationale: "Chongyun re-casts E in round 2" },
      { endpoint: "frostFieldAtR3Start", preferred: "higher", rationale: "the frost field is still active at the start of round 3" },
    ],
    candidate: { section: "chooseActive", defId: 2203 },
    planId: "dd4e7337bba8",
    planFile: "output/portfolio-lineage-20261026/portfolio/plans/general.r0.json",
    opponentPlanId: "dd4e7337bba8",
    opponentKind: "mirror",
    gameVersion: "v4.8.0",
    seedBase: 960000,
    games: 16,
    alpha: 0.05,
    stopRule: "no retry, no seed change, no candidate expansion",
    humanHypothesis: "Sayu carries with Wolf's Gravestone; Chongyun re-casts E in T2 to keep the T3 infusion",
    ...over,
  }
}

describe("parseOpeningProbePrereg（形态校验）", () => {
  it("合法预注册逐字段解析（端点/候选/种子/身份/停止规则）", () => {
    const { prereg, errors } = parseOpeningProbePrereg(validPrereg())
    expect(errors).toEqual([])
    expect(prereg).toMatchObject({
      schema: OPENING_PREREG_SCHEMA,
      experimentId: "route-opening-human-hypotheses-20261103",
      unitId: "A",
      section: "chooseActive",
      candidate: { section: "chooseActive", defId: 2203 },
      planId: "dd4e7337bba8",
      opponentPlanId: "dd4e7337bba8",
      seedBase: 960000,
      games: 16,
      alpha: 0.05,
    })
    expect(prereg?.primary.endpoint).toBe("dealtThroughR3")
    expect(prereg?.secondary.map((s) => s.endpoint)).toEqual(["dealtR1", "chongyunEInR2", "frostFieldAtR3Start"])
  })

  it("schema 不符 / 未知端点 / 主次重复 / 候选节不一致 / 数值越界 全部拦下", () => {
    expect(parseOpeningProbePrereg(validPrereg({ schema: "x" })).prereg).toBeNull()
    const unknown = parseOpeningProbePrereg(validPrereg({ primary: { endpoint: "madeUp", preferred: "higher", rationale: "x" } }))
    expect(unknown.prereg).toBeNull()
    expect(unknown.errors.join(" ")).toContain("未知端点")
    const duplicate = parseOpeningProbePrereg(validPrereg({
      secondary: [{ endpoint: "dealtThroughR3", preferred: "higher", rationale: "dup" }],
    }))
    expect(duplicate.prereg).toBeNull()
    expect(duplicate.errors.join(" ")).toContain("重复出现主端点")
    const wrongSection = parseOpeningProbePrereg(validPrereg({ candidate: { section: "mulligan", defId: 2203 } }))
    expect(wrongSection.prereg).toBeNull()
    const badNumbers = parseOpeningProbePrereg(validPrereg({ seedBase: 1.5, games: 0, alpha: 2 }))
    expect(badNumbers.prereg).toBeNull()
    expect(badNumbers.errors.length).toBeGreaterThanOrEqual(3)
  })

  it("缺停止规则 / 人类假设原文 ⇒ 拒绝（预注册必须自证停止条件）", () => {
    const { prereg, errors } = parseOpeningProbePrereg(validPrereg({ stopRule: "", humanHypothesis: " " }))
    expect(prereg).toBeNull()
    expect(errors.join(" ")).toContain("stopRule")
    expect(errors.join(" ")).toContain("humanHypothesis")
  })
})

describe("preregRunMismatchErrorsOf（run 身份比对；不符即 fail-fast）", () => {
  const prereg = parseOpeningProbePrereg(validPrereg()).prereg as OpeningProbePreregV1
  const identity = {
    sections: ["chooseActive"] as const,
    planId: "dd4e7337bba8",
    opponentPlanId: "dd4e7337bba8",
    gameVersion: "v4.8.0",
    seedBase: 960000,
    games: 16,
    candidateArmGames: 16,
    alpha: 0.05,
    reuseBaseline: true,
    maxCandidates: 1,
    frozenPlan: null,
  }

  it("全匹配 ⇒ 零错误", () => {
    expect(preregRunMismatchErrorsOf(prereg, identity)).toEqual([])
  })

  it("逐项不符都点名（plan/opponent/version/seed/games/arms/alpha/reuse/maxCandidates/section）", () => {
    const bad = preregRunMismatchErrorsOf(prereg, {
      sections: ["mulligan"] as const,
      planId: "other-plan",
      opponentPlanId: null,
      gameVersion: "v4.7.0",
      seedBase: 1,
      games: 8,
      candidateArmGames: 8,
      alpha: 0.1,
      reuseBaseline: false,
      maxCandidates: 2,
      frozenPlan: null,
    })
    const joined = bad.join("\n")
    expect(joined).toContain("不含预注册节")
    expect(joined).toContain("基线计划 planId")
    expect(joined).toContain("对手计划 planId")
    expect(joined).toContain("gameVersion")
    expect(joined).toContain("seedBase")
    expect(joined).toContain("--games")
    expect(joined).toContain("候选臂局数")
    expect(joined).toContain("alpha")
    expect(joined).toContain("--reuse-baseline")
    expect(joined).toContain("--max-candidates 1")
  })
})

describe("frozenPlan（冻结完整复合候选计划）", () => {
  const sha = "a".repeat(64)
  const withFrozen = (over: Record<string, unknown> = {}) => validPrereg({
    frozenPlan: { file: "candidate.json", sha256: sha, planId: "feedface1234", parentPlanId: "dd4e7337bba8" },
    ...over,
  })

  it("合法 frozenPlan 逐字段解析", () => {
    const { prereg, errors } = parseOpeningProbePrereg(withFrozen())
    expect(errors).toEqual([])
    expect(prereg?.frozenPlan).toEqual({ file: "candidate.json", sha256: sha, planId: "feedface1234", parentPlanId: "dd4e7337bba8" })
  })

  it("frozenPlan 形态错误（sha 非 64 hex / 缺 parent / 非对象）⇒ 拒绝", () => {
    expect(parseOpeningProbePrereg(withFrozen({ frozenPlan: { file: "c", sha256: "xyz", planId: "p", parentPlanId: "q" } })).prereg).toBeNull()
    expect(parseOpeningProbePrereg(withFrozen({ frozenPlan: { file: "c", sha256: sha, planId: "p" } })).prereg).toBeNull()
    expect(parseOpeningProbePrereg(withFrozen({ frozenPlan: "nope" })).prereg).toBeNull()
  })

  it("run 身份：frozenPlan 缺失/不一致都点名；全匹配零错误", () => {
    const prereg = parseOpeningProbePrereg(withFrozen()).prereg as OpeningProbePreregV1
    const base = {
      sections: ["chooseActive"] as const,
      planId: "dd4e7337bba8",
      opponentPlanId: "dd4e7337bba8",
      gameVersion: "v4.8.0",
      seedBase: 960000,
      games: 16,
      candidateArmGames: 16,
      alpha: 0.05,
      reuseBaseline: true,
      maxCandidates: 1,
    }
    expect(preregRunMismatchErrorsOf(prereg, { ...base, frozenPlan: null }).join(" ")).toContain("未给 --candidate-plan")
    const mismatched = preregRunMismatchErrorsOf(prereg, {
      ...base,
      frozenPlan: { fileSha256: "b".repeat(64), planId: "other", parentPlanId: "other-parent" },
    }).join("\n")
    expect(mismatched).toContain("sha256")
    expect(mismatched).toContain("planId")
    expect(mismatched).toContain("parentPlanId")
    expect(preregRunMismatchErrorsOf(prereg, {
      ...base,
      frozenPlan: { fileSha256: sha, planId: "feedface1234", parentPlanId: "dd4e7337bba8" },
    })).toEqual([])
    // 预注册没有 frozenPlan，但 run 给了 ⇒ 拒绝（候选集合必须在跑前冻结）
    const noFrozen = parseOpeningProbePrereg(validPrereg()).prereg as OpeningProbePreregV1
    expect(preregRunMismatchErrorsOf(noFrozen, {
      ...base,
      frozenPlan: { fileSha256: sha, planId: "feedface1234", parentPlanId: "dd4e7337bba8" },
    }).join(" ")).toContain("没有 frozenPlan 身份")
  })
})

describe("phase 与探索种子（P0-2 两阶段）", () => {
  const explorationLadder = seedLadderOf(950000, 16)

  it("phase=exploration 合法；不接受 explorationSeeds（探索种子由 seedBase/games 声明）", () => {
    const ok = parseOpeningProbePrereg(validPrereg({ phase: "exploration" }))
    expect(ok.errors).toEqual([])
    expect(ok.prereg?.phase).toBe("exploration")
    const wrong = parseOpeningProbePrereg(validPrereg({ phase: "exploration", explorationSeeds: explorationLadder }))
    expect(wrong.prereg).toBeNull()
    expect(wrong.errors.join(" ")).toContain("只在 phase=confirmation 时有效")
  })

  it("未知 phase / 无 phase 时给 explorationSeeds 都拒绝", () => {
    expect(parseOpeningProbePrereg(validPrereg({ phase: "confirm" })).prereg).toBeNull()
    const noPhase = parseOpeningProbePrereg(validPrereg({ explorationSeeds: [] }))
    expect(noPhase.prereg).toBeNull()
    expect(noPhase.errors.join(" ")).toContain("只在 phase=confirmation 时有效")
  })

  it("phase=confirmation 必须显式声明 explorationSeeds（空数组合法 = 探索期没跑种子）", () => {
    const missing = parseOpeningProbePrereg(validPrereg({ phase: "confirmation" }))
    expect(missing.prereg).toBeNull()
    expect(missing.errors.join(" ")).toContain("必须显式声明探索期种子")
    const empty = parseOpeningProbePrereg(validPrereg({ phase: "confirmation", explorationSeeds: [] }))
    expect(empty.errors).toEqual([])
    expect(empty.prereg?.explorationSeeds).toEqual([])
  })

  it("确认种子与探索种子重叠 ⇒ 拒绝并点名重叠种子（看过的种子不得用于确认）", () => {
    const parsed = parseOpeningProbePrereg(validPrereg({
      phase: "confirmation",
      explorationSeeds: [950000, 960000, 960001, 960005],
    }))
    expect(parsed.prereg).toBeNull()
    const joined = parsed.errors.join(" ")
    expect(joined).toContain("重叠")
    expect(joined).toContain("960000")
    expect(joined).toContain("960005")
    expect(joined).toContain("全新种子阶梯")
  })

  it("不相交的确认种子 ⇒ 零错误；种子列表形态错误（负数/重复/非整数）也拦", () => {
    const ok = parseOpeningProbePrereg(validPrereg({ phase: "confirmation", explorationSeeds: explorationLadder }))
    expect(ok.errors).toEqual([])
    expect(ok.prereg?.explorationSeeds).toEqual(explorationLadder)
    expect(seedOverlapOf(explorationLadder, seedLadderOf(960000, 16))).toEqual([])
    const bad = parseOpeningProbePrereg(validPrereg({ phase: "confirmation", explorationSeeds: [1, 1, -2, 3.5] }))
    expect(bad.prereg).toBeNull()
    expect(bad.errors.length).toBeGreaterThanOrEqual(3)
  })

  it("旧单阶段预注册（无 phase 键）解析结果不含 phase/explorationSeeds（默认兼容）", () => {
    const legacy = parseOpeningProbePrereg(validPrereg())
    expect(legacy.errors).toEqual([])
    expect(legacy.prereg?.phase).toBeUndefined()
    expect(legacy.prereg?.explorationSeeds).toBeUndefined()
    expect("phase" in (legacy.prereg as object)).toBe(false)
  })

  it("run 身份：探索期允许多候选；旧单阶段/确认期仍要求 --max-candidates 1", () => {
    const exploration = parseOpeningProbePrereg(validPrereg({ phase: "exploration" })).prereg as OpeningProbePreregV1
    const identity = {
      sections: ["chooseActive"] as const,
      planId: "dd4e7337bba8",
      opponentPlanId: "dd4e7337bba8",
      gameVersion: "v4.8.0",
      seedBase: 960000,
      games: 16,
      candidateArmGames: 16,
      alpha: 0.05,
      reuseBaseline: true,
      maxCandidates: 2,
      frozenPlan: null,
    }
    expect(preregRunMismatchErrorsOf(exploration, identity)).toEqual([])
    const legacy = parseOpeningProbePrereg(validPrereg()).prereg as OpeningProbePreregV1
    expect(preregRunMismatchErrorsOf(legacy, identity).join(" ")).toContain("--max-candidates 1")
    const confirmation = parseOpeningProbePrereg(validPrereg({
      phase: "confirmation",
      explorationSeeds: explorationLadder,
    })).prereg as OpeningProbePreregV1
    expect(preregRunMismatchErrorsOf(confirmation, identity).join(" ")).toContain("--max-candidates 1")
    expect(preregRunMismatchErrorsOf(confirmation, { ...identity, maxCandidates: 1 })).toEqual([])
  })

  it("run 身份：确认期种子与探索种子重叠时直接拒绝（即使预注册自洽）", () => {
    const confirmation = parseOpeningProbePrereg(validPrereg({
      phase: "confirmation",
      explorationSeeds: explorationLadder,
    })).prereg as OpeningProbePreregV1
    const overlapping = preregRunMismatchErrorsOf(confirmation, {
      sections: ["chooseActive"] as const,
      planId: "dd4e7337bba8",
      opponentPlanId: "dd4e7337bba8",
      gameVersion: "v4.8.0",
      seedBase: 950008,
      games: 16,
      candidateArmGames: 16,
      alpha: 0.05,
      reuseBaseline: true,
      maxCandidates: 1,
      frozenPlan: null,
    })
    expect(overlapping.join(" ")).toContain("重叠")
    expect(overlapping.join(" ")).toContain("950008")
  })
})

// ── P1-8 多候选：候选数 / 候选集合 / 种子阶梯 ────────────────────────────

const shaA = "a".repeat(64)
const shaB = "b".repeat(64)

describe("候选数与多重比较阈值（α/(3×k)）", () => {
  it("candidateCount=2 ⇒ 分母 6、阈值 α/6；缺省 ⇒ α/3（旧口径不变）", () => {
    const two = parseOpeningProbePrereg(validPrereg({
      candidateCount: 2,
      candidatePlans: [{ planId: "p1", sha256: shaA }, { planId: "p2", sha256: shaB }],
    }))
    expect(two.errors).toEqual([])
    expect(two.prereg?.candidateCount).toBe(2)
    expect(preregThresholdOf(two.prereg as OpeningProbePreregV1)).toEqual({
      sections: 3,
      candidates: 2,
      denominator: 6,
      threshold: 0.05 / 6,
    })
    const legacy = parseOpeningProbePrereg(validPrereg()).prereg as OpeningProbePreregV1
    expect(legacy.candidateCount).toBeUndefined()
    expect(preregThresholdOf(legacy)).toEqual({ sections: 3, candidates: 1, denominator: 3, threshold: 0.05 / 3 })
  })

  it("candidateCount>1 但没冻结候选集合 ⇒ 拒绝（多重比较的 k 必须有身份依据）", () => {
    const bad = parseOpeningProbePrereg(validPrereg({ candidateCount: 2 }))
    expect(bad.prereg).toBeNull()
    expect(bad.errors.join(" ")).toContain("candidateCount>1")
  })

  it("candidateCount 与 candidatePlans 长度不一致 ⇒ 拒绝；candidatePlans 与 frozenPlan 互斥", () => {
    const mismatch = parseOpeningProbePrereg(validPrereg({
      candidateCount: 3,
      candidatePlans: [{ planId: "p1", sha256: shaA }, { planId: "p2", sha256: shaB }],
    }))
    expect(mismatch.prereg).toBeNull()
    expect(mismatch.errors.join(" ")).toContain("candidateCount=3")
    const both = parseOpeningProbePrereg(validPrereg({
      candidatePlans: [{ planId: "p1", sha256: shaA }, { planId: "p2", sha256: shaB }],
      frozenPlan: { file: "c.json", sha256: shaA, planId: "p1", parentPlanId: "dd4e7337bba8" },
    }))
    expect(both.prereg).toBeNull()
    expect(both.errors.join(" ")).toContain("互斥")
  })

  it("candidatePlans 形态：少于 2 个 / sha 非法 / planId 重复 / sha 重复 全部拦", () => {
    expect(parseOpeningProbePrereg(validPrereg({ candidatePlans: [{ planId: "p1", sha256: shaA }] })).prereg).toBeNull()
    expect(parseOpeningProbePrereg(validPrereg({
      candidatePlans: [{ planId: "p1", sha256: "not-hex" }, { planId: "p2", sha256: shaB }],
    })).prereg).toBeNull()
    expect(parseOpeningProbePrereg(validPrereg({
      candidatePlans: [{ planId: "p1", sha256: shaA }, { planId: "p1", sha256: shaB }],
    })).errors.join(" ")).toContain("重复")
    expect(parseOpeningProbePrereg(validPrereg({
      candidatePlans: [{ planId: "p1", sha256: shaA }, { planId: "p2", sha256: shaA }],
    })).errors.join(" ")).toContain("同字节")
  })
})

describe("种子阶梯语义（P1-8）：候选间不重叠 / 探索确认隔离 / 候选↔base 共享是设计", () => {
  it("候选↔base 共享阶梯是配对设计（CRN），文案写明不是重叠", () => {
    expect(OPENING_SEED_CRN_NOTE).toContain("NOT an overlap")
    expect(OPENING_SEED_CRN_NOTE).toContain("common random numbers")
    // 审计只比较候选阶梯：base 不在入参里 ⇒ 不可能把合理配对误判成违规
    const audit = seedLadderAuditOf({ ladders: [{ id: "A", seeds: seedLadderOf(1000, 16) }, { id: "B", seeds: seedLadderOf(2000, 16) }] })
    expect(audit.ok).toBe(true)
    expect(audit.overlaps).toEqual([])
  })

  it("候选间阶梯重叠 ⇒ cross-candidate 违规（列出重叠种子）", () => {
    const audit = seedLadderAuditOf({
      ladders: [{ id: "A", seeds: seedLadderOf(1000, 16) }, { id: "B", seeds: seedLadderOf(1008, 16) }],
    })
    expect(audit.ok).toBe(false)
    expect(audit.overlaps[0]).toMatchObject({ kind: "cross-candidate", aId: "A", bId: "B" })
    expect(audit.overlaps[0]?.overlap).toEqual([1008, 1009, 1010, 1011, 1012, 1013, 1014, 1015])
    expect(audit.issues.join(" ")).toContain("候选间种子阶梯重叠")
    expect(audit.issues.join(" ")).toContain("shared-crn")
  })

  it("shared-crn：**完全相同**的阶梯才登记为共享 CRN，不判违规", () => {
    const audit = seedLadderAuditOf({
      ladders: [{ id: "A", seeds: seedLadderOf(1000, 16) }, { id: "B", seeds: seedLadderOf(1000, 16) }],
      pairing: "shared-crn",
    })
    expect(audit.ok).toBe(true)
    expect(audit.issues).toEqual([])
    expect(audit.overlaps).toHaveLength(1)
    expect(audit.overlaps[0]).toMatchObject({ kind: "shared-crn", aId: "A", bId: "B" })
  })

  it("shared-crn：disjoint 或起点不同都拒绝（共享 CRN 必须是同一条阶梯）", () => {
    const disjoint = seedLadderAuditOf({
      ladders: [{ id: "A", seeds: seedLadderOf(1000, 16) }, { id: "B", seeds: seedLadderOf(2000, 16) }],
      pairing: "shared-crn",
    })
    expect(disjoint.ok).toBe(false)
    expect(disjoint.issues.join(" ")).toContain("完全一致")

    const shifted = seedLadderAuditOf({
      ladders: [{ id: "A", seeds: seedLadderOf(1000, 16) }, { id: "B", seeds: seedLadderOf(1001, 16) }],
      pairing: "shared-crn",
    })
    expect(shifted.ok).toBe(false)
    expect(shifted.issues.join(" ")).toContain("完全一致")
  })

  it("candidateLadders + shared-crn：预注册形态要求全部阶梯完全相同；本轮阶梯必须等于它", () => {
    const identical = parseOpeningProbePrereg(validPrereg({
      candidateSeedPairing: "shared-crn",
      candidateLadders: [{ id: "A", seedBase: 960000, games: 16 }, { id: "B", seedBase: 960000, games: 16 }],
    }))
    expect(identical.errors).toEqual([])
    const prereg = identical.prereg as OpeningProbePreregV1
    const base = {
      sections: ["chooseActive"] as const,
      planId: "dd4e7337bba8",
      opponentPlanId: "dd4e7337bba8",
      gameVersion: "v4.8.0",
      seedBase: 960000,
      games: 16,
      candidateArmGames: 16,
      alpha: 0.05,
      reuseBaseline: true,
      maxCandidates: 1,
      frozenPlan: null,
    }
    expect(preregRunMismatchErrorsOf(prereg, base)).toEqual([])
    expect(preregRunMismatchErrorsOf(prereg, { ...base, seedBase: 960008 }).join(" ")).toContain("shared-crn 要求本轮阶梯")

    const disjoint = parseOpeningProbePrereg(validPrereg({
      candidateSeedPairing: "shared-crn",
      candidateLadders: [{ id: "A", seedBase: 960000, games: 16 }, { id: "B", seedBase: 960016, games: 16 }],
    }))
    expect(disjoint.prereg).toBeNull()
    expect(disjoint.errors.join(" ")).toContain("完全一致")

    const shifted = parseOpeningProbePrereg(validPrereg({
      candidateSeedPairing: "shared-crn",
      candidateLadders: [{ id: "A", seedBase: 960000, games: 16 }, { id: "B", seedBase: 960001, games: 16 }],
    }))
    expect(shifted.prereg).toBeNull()
    expect(shifted.errors.join(" ")).toContain("完全一致")
  })

  it("确认期阶梯与探索种子重叠 ⇒ exploration-confirmation 违规（P0-2）", () => {
    const audit = seedLadderAuditOf({
      ladders: [{ id: "A", seeds: seedLadderOf(1000, 16) }],
      explorationSeeds: [1010, 1011],
    })
    expect(audit.ok).toBe(false)
    expect(audit.overlaps[0]).toMatchObject({ kind: "exploration-confirmation", aId: "A", bId: "explorationSeeds" })
    expect(audit.issues.join(" ")).toContain("确认期种子与探索期种子重叠")
  })

  it("candidateLadders 解析：不重叠通过；重叠 / games 不一致 / 单条 全部拦", () => {
    const ok = parseOpeningProbePrereg(validPrereg({
      candidateLadders: [{ id: "A", seedBase: 960000, games: 16 }, { id: "B", seedBase: 960016, games: 16 }],
    }))
    expect(ok.errors).toEqual([])
    expect(ok.prereg?.candidateLadders).toEqual([
      { id: "A", seedBase: 960000, games: 16 },
      { id: "B", seedBase: 960016, games: 16 },
    ])
    // 重叠（B 起点落在 A 的阶梯内）
    const overlap = parseOpeningProbePrereg(validPrereg({
      candidateLadders: [{ id: "A", seedBase: 960000, games: 16 }, { id: "B", seedBase: 960010, games: 16 }],
    }))
    expect(overlap.prereg).toBeNull()
    expect(overlap.errors.join(" ")).toContain("候选间种子阶梯重叠")
    // 每条 n 必须相同（α/(3k) 分母可比）
    const gamesMismatch = parseOpeningProbePrereg(validPrereg({
      candidateLadders: [{ id: "A", seedBase: 960000, games: 16 }, { id: "B", seedBase: 960016, games: 8 }],
    }))
    expect(gamesMismatch.errors.join(" ")).toContain("每候选配对 n 必须相同")
    // 单条阶梯不算"多候选"
    expect(parseOpeningProbePrereg(validPrereg({
      candidateLadders: [{ id: "A", seedBase: 960000, games: 16 }],
    })).prereg).toBeNull()
  })

  it("确认期 candidateLadders 与 explorationSeeds 重叠 ⇒ 直接拒绝", () => {
    const bad = parseOpeningProbePrereg(validPrereg({
      phase: "confirmation",
      explorationSeeds: [960010],
      candidateLadders: [{ id: "A", seedBase: 960000, games: 16 }, { id: "B", seedBase: 960016, games: 16 }],
    }))
    expect(bad.prereg).toBeNull()
    expect(bad.errors.join(" ")).toContain("确认期种子与探索期种子重叠")
  })
})

describe("run 身份：多候选集合与阶梯必须落在预注册内（跑前 fail-fast）", () => {
  const base = {
    sections: ["chooseActive"] as const,
    planId: "dd4e7337bba8",
    opponentPlanId: "dd4e7337bba8",
    gameVersion: "v4.8.0",
    seedBase: 960000,
    games: 16,
    candidateArmGames: 16,
    alpha: 0.05,
    reuseBaseline: true,
    maxCandidates: 1,
  }
  const multi = () => parseOpeningProbePrereg(validPrereg({
    candidateCount: 2,
    candidatePlans: [{ planId: "planA", sha256: shaA }, { planId: "planB", sha256: shaB }],
    candidateLadders: [{ id: "A", seedBase: 960000, games: 16 }, { id: "B", seedBase: 960016, games: 16 }],
  })).prereg as OpeningProbePreregV1
  const planA = { fileSha256: shaA, planId: "planA", parentPlanId: "dd4e7337bba8" }
  const planB = { fileSha256: shaB, planId: "planB", parentPlanId: "dd4e7337bba8" }

  it("多候选 run（2 个冻结计划 + 本轮阶梯 = A）零错误；--max-candidates 只约束机械枚举", () => {
    expect(preregRunMismatchErrorsOf(multi(), {
      ...base,
      maxCandidates: 3,
      frozenPlan: planA,
      frozenPlans: [planA, planB],
    })).toEqual([])
  })

  it("未给 --candidate-plan / 给了集合外的计划 ⇒ 拒绝", () => {
    const missing = preregRunMismatchErrorsOf(multi(), { ...base, frozenPlan: null })
    expect(missing.join(" ")).toContain("未给 --candidate-plan")
    const unknown = preregRunMismatchErrorsOf(multi(), {
      ...base,
      frozenPlan: planA,
      frozenPlans: [planA, { fileSha256: "c".repeat(64), planId: "planC", parentPlanId: "dd4e7337bba8" }],
    })
    expect(unknown.join(" ")).toContain("不在预注册 candidatePlans 内")
  })

  it("本轮种子阶梯不在 candidateLadders 内 ⇒ 拒绝（候选间阶梯不得重叠）", () => {
    const wrongLadder = preregRunMismatchErrorsOf(multi(), {
      ...base,
      seedBase: 960008,
      frozenPlan: planA,
      frozenPlans: [planA, planB],
    })
    expect(wrongLadder.join(" ")).toContain("不在预注册 candidateLadders 内")
  })

  it("预注册只冻结 1 个候选计划、run 却给 2 个 ⇒ 拒绝（多候选要用 candidatePlans）", () => {
    const single = parseOpeningProbePrereg(validPrereg({
      frozenPlan: { file: "c.json", sha256: shaA, planId: "planA", parentPlanId: "dd4e7337bba8" },
    })).prereg as OpeningProbePreregV1
    const errors = preregRunMismatchErrorsOf(single, { ...base, maxCandidates: 2, frozenPlan: planA, frozenPlans: [planA, planB] })
    expect(errors.join(" ")).toContain("预注册只冻结了 1 个候选计划")
  })
})
