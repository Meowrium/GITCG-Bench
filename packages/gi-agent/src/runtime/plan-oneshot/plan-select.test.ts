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
 * plan-select 单测（P1-2 验收）：
 * ① 纯选择规则各分支——主键（noopShare 升序）优先 / 容忍带内次键（winRate 降序）平局裁决 /
 *    带边界（≤ 进带、> 出带）/ 缺失数据退化（noopShare=null 与 casts 不足**都不得当 0%**，
 *    且一律排在可测候选之后）/ 全部未测时退化为 winRate / 单候选 / 全并列（id 字典序兜底）/
 *    确定性（输入顺序无关）/ 越界值当缺失 / 空输入与重复 id 报错；
 * ② CLI 接线测试——参数解析（label=path / basename 推导 / 必需项 / 非法值）、协议 v2 配对公式
 *    （dir1.wins + dir2.opponent.losses）、候选读数装配（`candidateReadingOf` → `toSelectionCandidate`
 *    → `assemblePlanSelectReport` 端到端接线：合成 summary 进，top-1 与报告出）、报告渲染。
 *
 * 数据全部**手工构造最小读数 / 合成 summary**，不依赖 output/ 与真实对局
 * （口径见 docs/plans/2026-09-17-decision-precision-progress.md §5 P1-2 / §6.3）。
 */

import { describe, expect, it } from "vitest"
import type { PlanBatchSummary } from "./batch-runner.js"
import {
  PLAN_SELECT_DEFAULTS,
  PLAN_SELECT_GUARDS,
  renderPlanSelectionLine,
  renderPlanSelectionMarkdown,
  renderPlanSelectionTable,
  selectPlanCandidate,
  type PlanSelectionCandidate,
} from "./plan-select.js"
import {
  assemblePlanSelectReport,
  candidateReadingOf,
  noopReadingOf,
  pairedScoreOf,
  parseCandidateSpec,
  parsePlanSelectArgs,
  readBatchSummary,
  renderPlanSelectMarkdown,
  runDirNamesOf,
  toSelectionCandidate,
  type PlanSelectCandidateReading,
  type PlanSelectNoopReading,
} from "./cli/run-plan-select.js"

// ── 最小构造器 ────────────────────────────────────────────────────────

function cand(partial: Partial<PlanSelectionCandidate> & { id: string }): PlanSelectionCandidate {
  return {
    winRate: 0.5,
    noopShare: 0.5,
    casts: 200,
    pairedSlots: 64,
    ...partial,
  }
}

function noopReading(partial: Partial<PlanSelectNoopReading> = {}): PlanSelectNoopReading {
  return { casts: 200, zeroEffect: 20, share: 0.1, games: 16, line: "noop-cast ...", ...partial }
}

function batchSummary(partial: Partial<PlanBatchSummary> & { planId: string; wins: number; losses: number; draws: number }): PlanBatchSummary {
  const games = partial.wins + partial.losses + partial.draws
  return {
    gameVersion: "v4.8.0",
    games,
    seedBase: 99750000,
    alternateFirstPlayer: true,
    winRate: games > 0 ? partial.wins / games : 0,
    avgRounds: 8,
    avgCoverage: 0.5,
    fallbackRate: 0,
    perRuleHits: {},
    perRuleThenMiss: {},
    perRuleThenMissAvailability: {},
    perRuleThenMissPreviewFiltered: {},
    perGame: [],
    ...partial,
  }
}

function readingOf(id: string, partial: {
  asMain?: { wins: number; losses: number; draws: number }
  asRefMain?: { wins: number; losses: number; draws: number }
  planIdAsRefMain?: string
  /** 反向批 summary.side1.json 里候选的 planId（缺省 = 与正向批候选一致） */
  planIdAsOpponent?: string
  asOpponentDraws?: number
  noop?: Partial<PlanSelectNoopReading>
} = {}): PlanSelectCandidateReading {
  const planIdAsMain = `plan-${id}`
  const planIdAsRefMain = partial.planIdAsRefMain ?? "plan-REF"
  const planIdAsOpponent = partial.planIdAsOpponent ?? planIdAsMain
  const asMain = partial.asMain ?? { wins: 10, losses: 4, draws: 2 }
  const asRefMain = partial.asRefMain ?? { wins: 3, losses: 9, draws: 4 }
  return candidateReadingOf({
    id,
    planFile: `${id}.plan.json`,
    planId: planIdAsMain,
    runs: { candidateVsReference: `runs/${id}.candidate-vs-reference`, referenceVsCandidate: `runs/${id}.reference-vs-candidate` },
    candidateAsMain: batchSummary({ planId: planIdAsMain, ...asMain }),
    opponentAsMain: batchSummary({ planId: planIdAsRefMain, ...asRefMain }),
    candidateAsOpponent: batchSummary({ planId: planIdAsOpponent, wins: 0, losses: 0, draws: partial.asOpponentDraws ?? asRefMain.draws }),
    noop: noopReading(partial.noop),
  })
}

// ── ① 纯选择规则 ──────────────────────────────────────────────────────

describe("plan-select：主键（noopShare 升序）", () => {
  it("noopShare 差超容忍带 ⇒ 选最干净者，即使 winRate 明显更低", () => {
    const r = selectPlanCandidate([
      cand({ id: "clean-weak", noopShare: 0.1, winRate: 0.3 }),
      cand({ id: "dirty-strong", noopShare: 0.6, winRate: 0.95 }),
    ])
    expect(r.selected.id).toBe("clean-weak")
    expect(r.key).toBe("noopShare")
    expect(r.primaryDiscriminates).toBe(true)
    expect(r.ranking.map((x) => x.id)).toEqual(["clean-weak", "dirty-strong"])
    expect(r.ranking[0].reason).toContain("主键 noopShare")
  })

  it("带内成员压过带外高分候选（6pp 差 = 带外）", () => {
    const r = selectPlanCandidate(
      [
        cand({ id: "in-band", noopShare: 0.10, winRate: 0.2 }),
        cand({ id: "behind-band", noopShare: 0.16, winRate: 0.9 }),
      ],
      { noopTolerance: 0.05 },
    )
    expect(r.selected.id).toBe("in-band")
    expect(r.primaryBandIds).toEqual(["in-band"])
  })
})

describe("plan-select：次键（winRate 降序）与容忍带边界", () => {
  it("带内并列 ⇒ 次键 winRate 高者胜；主键无动态范围（primaryDiscriminates=false）", () => {
    const r = selectPlanCandidate([
      cand({ id: "low-wr", noopShare: 0.10, winRate: 0.25 }),
      cand({ id: "high-wr", noopShare: 0.12, winRate: 0.80 }),
    ])
    expect(r.selected.id).toBe("high-wr")
    expect(r.key).toBe("winRate")
    expect(r.primaryDiscriminates).toBe(false)
    expect(r.primaryBandIds).toEqual(["low-wr", "high-wr"])
  })

  it("带边界：恰好 = 容忍带 ⇒ 进带；超出 1pp ⇒ 出带", () => {
    const inBand = selectPlanCandidate([
      cand({ id: "a", noopShare: 0.10, winRate: 0.1 }),
      cand({ id: "b", noopShare: 0.15, winRate: 0.9 }),
    ])
    expect(inBand.primaryBandIds).toEqual(["a", "b"])
    expect(inBand.selected.id).toBe("b")
    const outBand = selectPlanCandidate([
      cand({ id: "a", noopShare: 0.10, winRate: 0.1 }),
      cand({ id: "b", noopShare: 0.16, winRate: 0.9 }),
    ])
    expect(outBand.primaryBandIds).toEqual(["a"])
    expect(outBand.selected.id).toBe("a")
  })

  it("带内次键缺失（winRate=null）⇒ 让位给有读数的候选", () => {
    const r = selectPlanCandidate([
      cand({ id: "no-wr", noopShare: 0.10, winRate: null, pairedSlots: 0 }),
      cand({ id: "has-wr", noopShare: 0.11, winRate: 0.4 }),
    ])
    expect(r.selected.id).toBe("has-wr")
  })

  it("带内 winRate 并列 ⇒ 回落到 noopShare 升序，再并列则 id 字典序", () => {
    const byNoop = selectPlanCandidate([
      cand({ id: "z", noopShare: 0.13, winRate: 0.5 }),
      cand({ id: "y", noopShare: 0.11, winRate: 0.5 }),
    ])
    expect(byNoop.selected.id).toBe("y")
    const byId = selectPlanCandidate([
      cand({ id: "z", noopShare: 0.11, winRate: 0.5 }),
      cand({ id: "y", noopShare: 0.11, winRate: 0.5 }),
    ])
    expect(byId.selected.id).toBe("y")
  })
})

describe("plan-select：缺失数据退化（缺失不得当 0%）", () => {
  it("noopShare=null 的候选即使 winRate 接近满分也不得当选（排到可测候选之后）", () => {
    const r = selectPlanCandidate([
      cand({ id: "unmeasured", noopShare: null, winRate: 0.99, casts: 300 }),
      cand({ id: "measured-dirty", noopShare: 0.9, winRate: 0.1 }),
    ])
    expect(r.selected.id).toBe("measured-dirty")
    expect(r.ranking[1].measurable).toBe(false)
    expect(r.ranking[1].key).toBe("unmeasured")
    expect(r.warnings.some((w) => w.includes("缺失不当 0%"))).toBe(true)
  })

  it("casts 不足（3 次）的 0% 零收益率**不得**当最优（不当 0% 读）", () => {
    const r = selectPlanCandidate([
      cand({ id: "tiny-sample-0pct", noopShare: 0, casts: 3, winRate: 0.99 }),
      cand({ id: "enough-sample", noopShare: 0.4, casts: 200, winRate: 0.2 }),
    ])
    expect(r.selected.id).toBe("enough-sample")
    expect(r.ranking[0].measurable).toBe(true)
    expect(r.ranking.map((x) => x.id)).toEqual(["enough-sample", "tiny-sample-0pct"])
    expect(r.warnings.some((w) => w.includes("样本不足"))).toBe(true)
  })

  it("casts=0 且 noopShare=0 ⇒ 未测（0/0 不是 0%）；单候选全不可测 ⇒ 定位键退化为 winRate", () => {
    const r = selectPlanCandidate([cand({ id: "zero-casts", noopShare: 0, casts: 0, winRate: 0.9 })])
    expect(r.selected.measurable).toBe(false)
    expect(r.measurableIds).toEqual([])
    // 全部候选都不可测 ⇒ 只能按 winRate 选（key = winRate），但该候选仍标 measurable=false
    expect(r.selected.key).toBe("winRate")
    expect(r.warnings.some((w) => w.includes("退化为按 winRate"))).toBe(true)
  })

  it("全部不可测 ⇒ 退化为按 winRate 选，并在 warning 里显式声明退化", () => {
    const r = selectPlanCandidate([
      cand({ id: "a", noopShare: null, casts: 300, winRate: 0.3 }),
      cand({ id: "b", noopShare: null, casts: 300, winRate: 0.7 }),
    ])
    expect(r.selected.id).toBe("b")
    expect(r.key).toBe("winRate")
    expect(r.measurableIds).toEqual([])
    expect(r.warnings.some((w) => w.includes("退化为按 winRate"))).toBe(true)
  })

  it("越界 / 非有限的读数当缺失处理并记 warning", () => {
    const r = selectPlanCandidate([
      cand({ id: "bad-wr", noopShare: 0.2, winRate: 1.5 }),
      cand({ id: "bad-noop", noopShare: -0.1, winRate: 0.9, casts: 200 }),
    ])
    expect(r.selected.id).toBe("bad-wr")
    expect(r.key).toBe("noopShare")
    expect(r.warnings.some((w) => w.includes("winRate=1.5"))).toBe(true)
    expect(r.warnings.some((w) => w.includes("noopShare=-0.1"))).toBe(true)
  })
})

describe("plan-select：单候选 / 全并列 / 确定性 / 输入校验", () => {
  it("单候选 ⇒ 直接选中，且提示主键无比较对象", () => {
    const r = selectPlanCandidate([cand({ id: "only", noopShare: 0.3, winRate: 0.5 })])
    expect(r.selected.id).toBe("only")
    expect(r.ranking).toHaveLength(1)
    expect(r.primaryBandIds).toEqual(["only"])
    expect(r.warnings.some((w) => w.includes("只有 1 个候选可测"))).toBe(true)
  })

  it("全并列（noopShare/winRate/配对槽全同）⇒ id 字典序兜底", () => {
    const inputs = [
      cand({ id: "c", noopShare: 0.2, winRate: 0.5 }),
      cand({ id: "a", noopShare: 0.2, winRate: 0.5 }),
      cand({ id: "b", noopShare: 0.2, winRate: 0.5 }),
    ]
    const r = selectPlanCandidate(inputs)
    expect(r.selected.id).toBe("a")
    expect(r.ranking.map((x) => x.id)).toEqual(["a", "b", "c"])
    const shuffled = selectPlanCandidate([...inputs].reverse())
    expect(shuffled.ranking.map((x) => x.id)).toEqual(["a", "b", "c"])
  })

  it("确定性：候选输入顺序不影响名次（同输入恒同输出）", () => {
    const inputs = [
      cand({ id: "x", noopShare: 0.05, winRate: 0.3 }),
      cand({ id: "y", noopShare: 0.30, winRate: 0.9 }),
      cand({ id: "z", noopShare: null, casts: 0, winRate: 0.99 }),
    ]
    const a = selectPlanCandidate(inputs)
    const b = selectPlanCandidate([inputs[2], inputs[0], inputs[1]])
    expect(b.ranking.map((r) => r.id)).toEqual(a.ranking.map((r) => r.id))
    expect(b.selected.id).toBe(a.selected.id)
    expect(b.ranking.map((r) => r.reason)).toEqual(a.ranking.map((r) => r.reason))
  })

  it("空输入 / 重复 id ⇒ 抛错（id 是末位排序键，须唯一）", () => {
    expect(() => selectPlanCandidate([])).toThrow(/至少需要 1 个候选/)
    expect(() => selectPlanCandidate([cand({ id: "dup" }), cand({ id: "dup" })])).toThrow(/候选 id 重复/)
  })

  it("生效旋钮 = 缺省值（报告口径可复现）", () => {
    const r = selectPlanCandidate([cand({ id: "a" })])
    expect(r.params).toEqual(PLAN_SELECT_DEFAULTS)
    expect(r.guards).toEqual([...PLAN_SELECT_GUARDS])
    expect(r.guards.some((g) => g.includes("不得当 0%"))).toBe(true)
    expect(r.guards.some((g) => g.includes("容忍带"))).toBe(true)
  })
})

describe("plan-select：渲染", () => {
  it("汇总行 / 表 / markdown 段都带 top-1 与两条键", () => {
    const r = selectPlanCandidate([
      cand({ id: "a", noopShare: 0.0, winRate: 0.84, casts: 203, pairedSlots: 64 }),
      cand({ id: "b", noopShare: 0.46, winRate: 0.4 }),
    ])
    const line = renderPlanSelectionLine(r)
    expect(line).toContain("selected=a")
    expect(line).toContain("key=noopShare")
    expect(line).toContain("candidates=2")
    const table = renderPlanSelectionTable(r)
    expect(table).toContain("| 名次 | 候选 | 键 |")
    expect(table).toContain("| 1 | a | noopShare |")
    expect(table).toContain("| 2 | b | noopShare |")
    const md = renderPlanSelectionMarkdown(r)
    expect(md).toContain("## best-of-K 选择")
    expect(md).toContain("### 选择口径护栏")
    expect(md).toContain("min noopShare")
  })
})

// ── ② CLI 接线测试 ────────────────────────────────────────────────────

describe("plan:select CLI：参数解析", () => {
  const base = [
    "--candidate", "t0=plans/off/d1.t0.json",
    "--candidate", "t1=plans/off/d1.t1.json",
    "--reference", "plans/off/d1.t0.json",
    "--games", "16",
    "--seed-base", "99750000",
    "--out", "output/sel",
  ]

  it("解析 label=path；缺省值 = 缺省旋钮 + lean trace + window 1 + concurrency 4", () => {
    const args = parsePlanSelectArgs(base)
    expect(args.candidates).toEqual([
      { label: "t0", planFile: "plans/off/d1.t0.json" },
      { label: "t1", planFile: "plans/off/d1.t1.json" },
    ])
    expect(args.referencePlanFile).toBe("plans/off/d1.t0.json")
    expect(args.games).toBe(16)
    expect(args.seedBase).toBe(99750000)
    expect(args.outDir).toBe("output/sel")
    expect(args.concurrency).toBe(4)
    expect(args.traceSignatures).toBe("lean")
    expect(args.window).toBe(1)
    expect(args.selection).toEqual({
      minCasts: PLAN_SELECT_DEFAULTS.minCasts,
      minPairedSlots: PLAN_SELECT_DEFAULTS.minPairedSlots,
      noopTolerance: PLAN_SELECT_DEFAULTS.noopTolerance,
    })
  })

  it("无 `=` 的候选 ⇒ label = basename 去 .json；`--` 分隔符被忽略", () => {
    expect(parseCandidateSpec("plans/off/d1.t0.json")).toEqual({ label: "d1.t0", planFile: "plans/off/d1.t0.json" })
    expect(parseCandidateSpec("a=b=c.json")).toEqual({ label: "a", planFile: "b=c.json" })
    const args = parsePlanSelectArgs(["--", "--candidate", "p.json", "--reference", "r.json", "--games", "4", "--seed-base", "1", "--out", "o"])
    expect(args.candidates[0].label).toBe("p")
  })

  it("旋钮解析：--noop-tolerance 10(pp) → 0.1；--window 3 / --trace-signatures full / --min-casts / --min-paired-slots", () => {
    const args = parsePlanSelectArgs([
      ...base, "--noop-tolerance", "10", "--window", "3", "--trace-signatures", "full",
      "--min-casts", "50", "--min-paired-slots", "12", "--force", "--allow-opponent-mismatch",
      "--concurrency", "2", "--opponent-deck-code", "DECK", "--game-version", "v4.8.0",
    ])
    expect(args.selection.noopTolerance).toBeCloseTo(0.1, 12)
    expect(args.window).toBe(3)
    expect(args.traceSignatures).toBe("full")
    expect(args.selection.minCasts).toBe(50)
    expect(args.selection.minPairedSlots).toBe(12)
    expect(args.force).toBe(true)
    expect(args.allowOpponentMismatch).toBe(true)
    expect(args.concurrency).toBe(2)
    expect(args.opponentDeckCode).toBe("DECK")
    expect(args.gameVersion).toBe("v4.8.0")
  })

  it("必需项缺失 / 非法值 / 未知参数 / 重复 label ⇒ 抛错（fail-fast）", () => {
    // 删掉某个旗标**及其全部取值**（--candidate 可重复出现，必须一起删）
    const without = (flag: string): string[] => {
      const out: string[] = []
      for (let i = 0; i < base.length; i++) {
        if (base[i] === flag) {
          i++
          continue
        }
        out.push(base[i])
      }
      return out
    }
    expect(() => parsePlanSelectArgs(without("--candidate"))).toThrow(/至少需要 1 个 --candidate/)
    expect(() => parsePlanSelectArgs(without("--reference"))).toThrow(/必须提供 --reference/)
    expect(() => parsePlanSelectArgs(without("--games"))).toThrow(/必须提供 --games/)
    expect(() => parsePlanSelectArgs(without("--seed-base"))).toThrow(/必须提供 --seed-base/)
    expect(() => parsePlanSelectArgs(without("--out"))).toThrow(/必须提供 --out/)
    expect(() => parsePlanSelectArgs([...base, "--games", "0"])).toThrow(/--games 需为正整数/)
    expect(() => parsePlanSelectArgs([...base, "--seed-base", "x"])).toThrow(/--seed-base 需为整数/)
    expect(() => parsePlanSelectArgs([...base, "--window", "2"])).toThrow(/--window 需为 1\|3/)
    expect(() => parsePlanSelectArgs([...base, "--trace-signatures", "tiny"])).toThrow(/--trace-signatures 需为 full\|lean/)
    expect(() => parsePlanSelectArgs([...base, "--out"])).toThrow(/--out 需要参数/)
    expect(() => parsePlanSelectArgs([...base, "--nope"])).toThrow(/未知参数：--nope/)
    expect(() => parsePlanSelectArgs([...base, "stray.json"])).toThrow(/多余的位置参数/)
    expect(() => parsePlanSelectArgs([...base, "--candidate", "t0=other.json"])).toThrow(/label 重复/)
    expect(() => parsePlanSelectArgs([...base, "--candidate", "bad label=x.json"])).toThrow(/label 只允许/)
  })
})

describe("plan:select CLI：协议 v2 配对记分（接线测试）", () => {
  it("配对胜 = dir1（候选执舵）的 wins + dir2（参考执舵）的 losses；平局 0.5 记分", () => {
    // dir1（候选 X 执舵）：10-4-2；dir2（参考 REF 执舵）：3-9-4 ⇒ X 配对胜 = 10 + 9 = 19
    const score = pairedScoreOf(
      batchSummary({ planId: "X", wins: 10, losses: 4, draws: 2 }),
      batchSummary({ planId: "REF", wins: 3, losses: 9, draws: 4 }),
    )
    expect(score).toMatchObject({ wins: 19, losses: 7, draws: 6, slots: 32, decisive: 26 })
    expect(score.winRate).toBeCloseTo((19 + 3) / 32, 12)
    expect(score.drawRate).toBeCloseTo(6 / 32, 12)
    expect(score.planIdMismatch).toBe(false)
    expect(score.gamesMismatch).toBe(false)
  })

  it("与 analyze.py 逐字同源：off d1 t1 block-a 的真实产物 = 10-22（−37.5pp）", () => {
    // d1-off-t1-d1-a（X 执舵）= 3-13-0；d2-off-t1-d1-a（REF 执舵）= 9-7-0 ⇒ X 配对 = 3+7 : 13+9
    const score = pairedScoreOf(
      batchSummary({ planId: "X", wins: 3, losses: 13, draws: 0 }),
      batchSummary({ planId: "REF", wins: 9, losses: 7, draws: 0 }),
    )
    expect(score.wins).toBe(10)
    expect(score.losses).toBe(22)
    expect((score.wins - score.losses) / score.decisive).toBeCloseTo(-0.375, 12)
  })

  it("镜像 null（同树自比）⇒ 恒 50.0%", () => {
    const score = pairedScoreOf(
      batchSummary({ planId: "REF", wins: 8, losses: 8, draws: 0 }),
      batchSummary({ planId: "REF", wins: 8, losses: 8, draws: 0 }),
    )
    expect(score.winRate).toBe(0.5)
    // 两方向打同一棵树 = 配错臂 ⇒ 标志位（调用方记 warning）
    expect(score.planIdMismatch).toBe(true)
  })

  it("全平局 ⇒ winRate=0.5（0.5 记分）但 decisive=0（ΔWR 不可读）", () => {
    const score = pairedScoreOf(
      batchSummary({ planId: "X", wins: 0, losses: 0, draws: 16 }),
      batchSummary({ planId: "REF", wins: 0, losses: 0, draws: 16 }),
    )
    expect(score.winRate).toBe(0.5)
    expect(score.decisive).toBe(0)
    expect(score.drawRate).toBe(1)
  })

  it("局数不一致 ⇒ 标志位（调用方记 warning）", () => {
    const score = pairedScoreOf(
      batchSummary({ planId: "X", wins: 8, losses: 8, draws: 0, games: 16 }),
      batchSummary({ planId: "REF", wins: 8, losses: 8, draws: 0, games: 99 }),
    )
    expect(score.gamesMismatch).toBe(true)
    expect(score.planIdMismatch).toBe(false)
  })

  it("runDirNamesOf：label → 两个批跑目录名（确定性）", () => {
    expect(runDirNamesOf("d1-off-t0")).toEqual({
      candidateVsReference: "d1-off-t0.candidate-vs-reference",
      referenceVsCandidate: "d1-off-t0.reference-vs-candidate",
    })
  })
})

describe("plan:select CLI：候选读数装配 → 报告（端到端接线）", () => {
  it("candidateReadingOf：配对读数 + noop 读数进选择器输入；全平局记 warning", () => {
    const reading = readingOf("t0", { asMain: { wins: 0, losses: 0, draws: 16 }, asRefMain: { wins: 0, losses: 0, draws: 16 }, noop: { casts: 203, zeroEffect: 0, share: 0 } })
    expect(reading.paired.winRate).toBe(0.5)
    expect(reading.warnings.some((w) => w.includes("决胜局 0"))).toBe(true)
    expect(toSelectionCandidate(reading)).toEqual({ id: "t0", winRate: 0.5, noopShare: 0, casts: 203, pairedSlots: 32 })
  })

  it("两方向打了同一棵树（planId 相同）⇒ 配错臂告警；候选即参考（sameAsReference）⇒ 只报校准说明", () => {
    const reading = readingOf("t1", { planIdAsRefMain: "plan-t1" })
    expect(reading.paired.planIdMismatch).toBe(true)
    expect(reading.warnings.some((w) => w.includes("反向批没有换臂"))).toBe(true)
    const selfRef = candidateReadingOf({
      id: "ref",
      planFile: "ref.plan.json",
      planId: "plan-REF",
      runs: { candidateVsReference: "runs/ref.candidate-vs-reference", referenceVsCandidate: "runs/ref.reference-vs-candidate" },
      candidateAsMain: batchSummary({ planId: "plan-REF", wins: 8, losses: 8, draws: 0 }),
      opponentAsMain: batchSummary({ planId: "plan-REF", wins: 8, losses: 8, draws: 0 }),
      sameAsReference: true,
      noop: noopReading(),
    })
    expect(selfRef.paired.winRate).toBe(0.5)
    expect(selfRef.warnings.some((w) => w.includes("镜像 null 臂"))).toBe(true)
    expect(selfRef.warnings.some((w) => w.includes("反向批没有换臂"))).toBe(false)
  })

  it("反向批对手计划不是同一棵树 / 平局数不自洽 ⇒ 身份告警", () => {
    const wrongPlan = readingOf("t2", { planIdAsOpponent: "plan-other" })
    expect(wrongPlan.warnings.some((w) => w.includes("两方向打的不是同一棵树"))).toBe(true)
    const badDraws = readingOf("t3", { asOpponentDraws: 99 })
    expect(badDraws.warnings.some((w) => w.includes("平局数不自洽"))).toBe(true)
  })

  it("assemblePlanSelectReport：3 候选（合成 summary + 手工 noop）⇒ top-1 = 最干净者；报告带逐候选表", () => {
    const dirty = readingOf("dirty", { noop: { casts: 500, zeroEffect: 400, share: 0.8 } })
    const mid = readingOf("mid", { noop: { casts: 400, zeroEffect: 120, share: 0.3 } })
    const clean = readingOf("clean", { asMain: { wins: 15, losses: 1, draws: 0 }, asRefMain: { wins: 1, losses: 15, draws: 0 }, noop: { casts: 203, zeroEffect: 0, share: 0 } })
    const report = assemblePlanSelectReport({
      reference: { planFile: "plans/off/d1.t0.json", planId: "REF" },
      params: {
        games: 16, seedBase: 99750000, concurrency: 4, traceSignatures: "lean", window: 1,
        gameVersion: "v4.8.0", opponentDeckCode: "DECK", outDir: "output/sel",
      },
      readings: [dirty, mid, clean],
    })
    expect(report.version).toBe("PlanSelectV1")
    expect(report.selection.selected.id).toBe("clean")
    expect(report.selection.key).toBe("noopShare")
    expect(report.selection.ranking.map((r) => r.id)).toEqual(["clean", "mid", "dirty"])
    // 干净树的配对读数 = (15+15) 胜 / (1+1) 负 ⇒ 96.9%
    expect(clean.paired.wins).toBe(30)
    expect(clean.paired.losses).toBe(2)
    expect(report.candidates).toHaveLength(3)
    const md = renderPlanSelectMarkdown(report)
    expect(md).toContain("# plan:select 报告（best-of-K 选择器）")
    expect(md).toContain("## 逐候选读数")
    expect(md).toContain("| dirty |")
    expect(md).toContain("| clean |")
    expect(md).toContain("planId")
    expect(md).toContain("## 报告口径护栏")
    expect(md).toContain("d7 类慢速卡组")
  })

  it("noopReadingOf / readBatchSummary：目录不可读 ⇒ 无样本（不抛、不当作 0%）", async () => {
    const noop = await noopReadingOf("definitely-not-a-run-dir", 0, 1)
    expect(noop).toMatchObject({ casts: 0, zeroEffect: 0, share: null, games: 0 })
    expect(await readBatchSummary("definitely-not-a-run-dir", 0)).toBeNull()
    expect(await readBatchSummary("definitely-not-a-run-dir", 1)).toBeNull()
  })
})
