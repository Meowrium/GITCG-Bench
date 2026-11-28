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
 * plan:arena（协议 v3 CLI）单测：参数解析 / 批跑 config 生成 / 目录命名 /
 * 报告装配（合成 summary 进 → BT 与判定出）/ markdown 渲染 / 参考归属守卫接线。
 *
 * 数据全部手工构造，不跑真实对局、不读 output/。
 */

import { describe, expect, it } from "vitest"
import type { AnyGamePlanV1V2 } from "../game-plan-v2.js"
import { classifyStall, type ArenaNode, type ArenaPairing } from "../protocol-v3.js"
import {
  arenaBatchConfigOf,
  arenaRunDirNamesOf,
  assemblePlanArenaReport,
  btObservationsOf,
  parseArenaNodeSpec,
  parsePlanArenaArgs,
  renderPlanArenaMarkdown,
  type ArenaNodePlan,
  type PlanArenaReport,
} from "./run-plan-arena.js"

// ── 最小构造器 ────────────────────────────────────────────────────────

function fakePlan(planId: string, deckCode: string, gameVersion = "v4.8.0"): AnyGamePlanV1V2 {
  return { version: "GamePlanV1", planId, context: { deckCode, gameVersion } } as unknown as AnyGamePlanV1V2
}

function nodePlan(id: string, planId: string, arm?: string, kind: "candidate" | "reference" = "candidate"): ArenaNodePlan {
  const deckCode = "DECK-A"
  return {
    node: { id, kind, planId, planFile: `/p/${id}.json`, deckCode, ...(arm !== undefined ? { arm } : {}) },
    plan: fakePlan(planId, deckCode),
    planFile: `/p/${id}.json`,
    deckCode,
  }
}

// ── 参数解析 ──────────────────────────────────────────────────────────

describe("plan:arena 参数解析", () => {
  it("最小可用命令行（2 候选 + games + seed + out）", () => {
    const args = parsePlanArenaArgs([
      "--candidate", "a=/p/a.json", "--candidate", "b=/p/b.json",
      "--games", "8", "--seed-base", "99810100", "--out", "out/arena",
    ])
    expect(args.candidates).toHaveLength(2)
    expect(args.references).toHaveLength(0)
    expect(args.games).toBe(8)
    expect(args.seedBase).toBe(99810100)
    expect(args.outDir).toBe("out/arena")
    expect(args.traceSignatures).toBe("lean")
    expect(args.concurrency).toBe(4)
    expect(args.stall.maxRounds).toBe(15)
    expect(args.stall.drawRateThreshold).toBe(0.5)
    expect(args.stall.roundCapRatio).toBe(0.9)
  })

  it("无 = 时 label 由 basename 推导；带 = 时按 = 切分", () => {
    expect(parseArenaNodeSpec("/x/y/d1.t0.json")).toEqual({ label: "d1.t0", planFile: "/x/y/d1.t0.json" })
    expect(parseArenaNodeSpec("lbl=/x/y/z.json")).toEqual({ label: "lbl", planFile: "/x/y/z.json" })
    expect(() => parseArenaNodeSpec("lbl=")).toThrow(/缺少计划路径/)
  })

  it("--arm 归集到 label；参考参与节点总数校验", () => {
    const args = parsePlanArenaArgs([
      "--candidate", "econ1=/p/e1.json", "--reference", "off0=/p/o0.json",
      "--arm", "off0=off", "--arm", "econ1=econph",
      "--games", "4", "--seed-base", "1", "--out", "o",
    ])
    expect(args.arms).toEqual({ off0: "off", econ1: "econph" })
    expect(args.references.map((r) => r.label)).toEqual(["off0"])
  })

  it("stall 与 maxRounds 旋钮解析（pp / 比例）", () => {
    const args = parsePlanArenaArgs([
      "--candidate", "a=/p/a.json", "--candidate", "b=/p/b.json",
      "--games", "4", "--seed-base", "1", "--out", "o",
      "--stall-draw", "60", "--stall-round", "0.8", "--max-rounds", "12",
    ])
    expect(args.stall.drawRateThreshold).toBeCloseTo(0.6, 12)
    expect(args.stall.roundCapRatio).toBeCloseTo(0.8, 12)
    expect(args.stall.maxRounds).toBe(12)
  })

  it("trace-signatures / force / 放行旗标", () => {
    const args = parsePlanArenaArgs([
      "--candidate", "a=/p/a.json", "--candidate", "b=/p/b.json",
      "--games", "4", "--seed-base", "1", "--out", "o",
      "--trace-signatures", "full", "--force", "--allow-unverified-reference-arm", "--allow-opponent-mismatch",
    ])
    expect(args.traceSignatures).toBe("full")
    expect(args.force).toBe(true)
    expect(args.allowUnverifiedReferenceArm).toBe(true)
    expect(args.allowOpponentMismatch).toBe(true)
  })

  it("必需项缺失 / 非法值 ⇒ 抛错并带用法", () => {
    const base = ["--candidate", "a=/p/a.json", "--candidate", "b=/p/b.json"]
    expect(() => parsePlanArenaArgs([...base, "--seed-base", "1", "--out", "o"])).toThrow(/--games/)
    expect(() => parsePlanArenaArgs([...base, "--games", "4", "--out", "o"])).toThrow(/--seed-base/)
    expect(() => parsePlanArenaArgs([...base, "--games", "4", "--seed-base", "1"])).toThrow(/--out/)
    expect(() => parsePlanArenaArgs(["--candidate", "a=/p/a.json", "--games", "4", "--seed-base", "1", "--out", "o"]))
      .toThrow(/至少需要 2 个节点/)
    expect(() => parsePlanArenaArgs(["--games", "4", "--seed-base", "1", "--out", "o"]))
      .toThrow(/至少需要 1 个 --candidate/)
    expect(() => parsePlanArenaArgs([...base, "--games", "0", "--seed-base", "1", "--out", "o"])).toThrow(/--games/)
    expect(() => parsePlanArenaArgs([...base, "--games", "4", "--seed-base", "1.5", "--out", "o"])).toThrow(/--seed-base/)
    expect(() => parsePlanArenaArgs([...base, "--games", "4", "--seed-base", "1", "--out", "o", "--trace-signatures", "x"])).toThrow(/full\|lean/)
    expect(() => parsePlanArenaArgs([...base, "--games", "4", "--seed-base", "1", "--out", "o", "--stall-draw", "200"])).toThrow(/--stall-draw/)
    expect(() => parsePlanArenaArgs([...base, "--games", "4", "--seed-base", "1", "--out", "o", "--stall-round", "1.5"])).toThrow(/--stall-round/)
    expect(() => parsePlanArenaArgs([...base, "--games", "4", "--seed-base", "1", "--out", "o", "--nope"])).toThrow(/未知参数/)
    expect(() => parsePlanArenaArgs([...base, "--games", "4", "--seed-base", "1", "--out", "o", "stray"])).toThrow(/多余的位置参数/)
  })

  it("label 重复 / 非法字符 ⇒ 抛错", () => {
    expect(() => parsePlanArenaArgs([
      "--candidate", "a=/p/a.json", "--candidate", "a=/p/b.json",
      "--games", "4", "--seed-base", "1", "--out", "o",
    ])).toThrow(/label 重复/)
    expect(() => parsePlanArenaArgs([
      "--candidate", "a b=/p/a.json", "--candidate", "c=/p/b.json",
      "--games", "4", "--seed-base", "1", "--out", "o",
    ])).toThrow(/只允许/)
  })

  it("-- 被过滤（pnpm run 会传）", () => {
    const args = parsePlanArenaArgs([
      "--", "--candidate", "a=/p/a.json", "--candidate", "b=/p/b.json",
      "--games", "2", "--seed-base", "7", "--out", "o",
    ])
    expect(args.games).toBe(2)
    expect(args.seedBase).toBe(7)
  })
})

// ── 目录命名 / config ─────────────────────────────────────────────────

describe("plan:arena 目录命名与批跑 config", () => {
  it("双向目录名确定性且互为镜像", () => {
    expect(arenaRunDirNamesOf("a", "b")).toEqual({ aVsB: "a.vs.b", bVsA: "b.vs.a" })
    expect(arenaRunDirNamesOf("b", "a")).toEqual({ aVsB: "b.vs.a", bVsA: "a.vs.b" })
  })

  it("config 形状与 plan:batch 兼容（alternateFirstPlayer 恒 true；games/seedBase 同源）", () => {
    const cfg = arenaBatchConfigOf({
      planFile: "D:/p/a.json", opponentPlanFile: "D:/p/b.json", opponentDeckCode: "DECK",
      games: 8, seedBase: 99810100, concurrency: 3, outDir: "D:/o/runs/a.vs.b",
      gameVersion: "v4.8.0", traceSignatures: "lean",
    })
    expect(cfg).toEqual({
      planFile: "D:/p/a.json",
      opponent: { type: "plan", planFile: "D:/p/b.json" },
      opponentDeckCode: "DECK",
      games: 8,
      seedBase: 99810100,
      alternateFirstPlayer: true,
      concurrency: 3,
      outDir: "D:/o/runs/a.vs.b",
      gameVersion: "v4.8.0",
      traceSignatures: "lean",
    })
    expect(arenaBatchConfigOf({
      planFile: "a", opponentPlanFile: "b", opponentDeckCode: "D",
      games: 2, seedBase: 1, concurrency: 1, outDir: "o", gameVersion: "v4.8.0",
      traceSignatures: "full", force: true,
    }).force).toBe(true)
    // outDir 一律正斜杠（§6.6：config 里的路径必须是 D:/...）
    expect(arenaBatchConfigOf({
      planFile: "a", opponentPlanFile: "b", opponentDeckCode: "D",
      games: 2, seedBase: 1, concurrency: 1, outDir: "D:\\o\\runs\\a.vs.b",
      gameVersion: "v4.8.0", traceSignatures: "lean",
    }).outDir).toBe("D:/o/runs/a.vs.b")
  })
})

// ── 报告装配 ──────────────────────────────────────────────────────────

function params(report: Partial<PlanArenaReport["params"]> = {}): PlanArenaReport["params"] {
  return {
    gamesPerPairPerDirection: 8,
    seedBase: 99810100,
    concurrency: 4,
    traceSignatures: "lean",
    gameVersion: "v4.8.0",
    opponentDeckCode: null,
    outDir: "D:/o",
    stall: { drawRateThreshold: 0.5, roundCapRatio: 0.9, maxRounds: 15 },
    tieModePrimary: "half",
    bt: { maxIterations: 500, tolerance: 1e-10, ridge: 0 },
    ...report,
  }
}

describe("plan:arena 报告装配", () => {
  const nodes = [
    nodePlan("strong", "P-strong"),
    nodePlan("mid", "P-mid"),
    nodePlan("weak", "P-weak"),
  ]

  it("btObservationsOf：missing 配对不进 BT；stall 标记透传", () => {
    const obs = btObservationsOf([
      {
        a: "a", b: "b", kind: "pool", complete: true, missing: false, directions: 2,
        aWins: 10, bWins: 6, draws: 0, slots: 16, decisive: 16,
        aWinRate: 0.625, aWinRateDecisive: 0.625, deltaWR: 0.25, drawRate: 0,
        stall: classifyStall({ slots: 16, draws: 0 }),
        avgRounds: { aVsB: 5, bVsA: 5 }, runs: { aVsB: "r/ab", bVsA: "r/ba" }, warnings: [],
      },
      {
        a: "b", b: "c", kind: "pool", complete: false, missing: true, directions: 0,
        aWins: 0, bWins: 0, draws: 0, slots: 0, decisive: 0,
        aWinRate: null, aWinRateDecisive: null, deltaWR: null, drawRate: null,
        stall: classifyStall({ slots: 0, draws: 0 }),
        avgRounds: { aVsB: null, bVsA: null }, runs: { aVsB: "r/bc", bVsA: "r/cb" }, warnings: [],
      },
    ])
    expect(obs).toHaveLength(1)
    expect(obs[0]).toEqual({ a: "a", b: "b", aWins: 10, bWins: 6, draws: 0, stall: false })
  })

  it("装配：K=3 三对等局数 ⇒ 评级排序正确、三口径齐备、设计表含 K=2/4", () => {
    const pairings: ArenaPairing[] = [
      { a: "strong", b: "mid", kind: "pool" },
      { a: "strong", b: "weak", kind: "pool" },
      { a: "mid", b: "weak", kind: "pool" },
    ]
    // 用现成的配对读数生成器：手工构造 slots
    const mk = (a: string, b: string, aWins: number, bWins: number, draws = 0) => ({
      a, b, kind: "pool" as const, complete: true, missing: false, directions: 2,
      aWins, bWins, draws, slots: aWins + bWins + draws, decisive: aWins + bWins,
      aWinRate: (aWins + 0.5 * draws) / (aWins + bWins + draws),
      aWinRateDecisive: aWins + bWins > 0 ? aWins / (aWins + bWins) : null,
      deltaWR: aWins + bWins > 0 ? (aWins - bWins) / (aWins + bWins) : null,
      drawRate: draws / (aWins + bWins + draws),
      stall: classifyStall({ slots: aWins + bWins + draws, draws }),
      avgRounds: { aVsB: 5, bVsA: 5 },
      runs: { aVsB: `r/${a}.vs.${b}`, bVsA: `r/${b}.vs.${a}` },
      warnings: [],
    })
    const pairs = [
      mk("strong", "mid", 18, 6),
      mk("strong", "weak", 22, 2),
      mk("mid", "weak", 16, 8),
    ]
    const report = assemblePlanArenaReport({
      params: params(),
      nodes,
      pairings,
      pairs,
      guards: ["g1"],
      warnings: ["w1"],
    })
    expect(report.version).toBe("PlanArenaV1")
    expect(report.nodes.map((n) => n.id)).toEqual(["strong", "mid", "weak"])
    expect(report.bt.primary.ratings.strong).toBeGreaterThan(report.bt.primary.ratings.mid)
    expect(report.bt.primary.ratings.mid).toBeGreaterThan(report.bt.primary.ratings.weak)
    expect(report.bt.decisive.fittedIds).toHaveLength(3)
    expect(report.bt.stallExcluded).toBeNull()
    expect(report.achieved.contrastCount).toBe(3)
    expect(report.achieved.maxHalfWidth95Pp).toBeGreaterThan(0)
    expect(report.designTable.some((r) => r.poolSize === 2 && r.targetPp === 15)).toBe(true)
    expect(report.nodeReadings.map((n) => n.id)).toEqual(["strong", "mid", "weak"])
    expect(report.warnings).toEqual(["w1"])
  })

  it("有 stall 配对时另跑 excludeStall 敏感性口径", () => {
    const pairs = [{
      a: "x", b: "y", kind: "pool" as const, complete: true, missing: false, directions: 2,
      aWins: 0, bWins: 0, draws: 16, slots: 16, decisive: 0,
      aWinRate: 0.5, aWinRateDecisive: null, deltaWR: null, drawRate: 1,
      stall: classifyStall({ slots: 16, draws: 16, avgRoundsA: 15, avgRoundsB: 15 }),
      avgRounds: { aVsB: 15, bVsA: 15 },
      runs: { aVsB: "r/x.vs.y", bVsA: "r/y.vs.x" },
      warnings: [],
    }]
    const report = assemblePlanArenaReport({
      params: params(),
      nodes: [nodePlan("x", "Px"), nodePlan("y", "Py")],
      pairings: [{ a: "x", b: "y", kind: "pool" }],
      pairs,
      guards: [],
      warnings: [],
    })
    expect(report.bt.stallExcluded).not.toBeNull()
    // 主口径：全平局在 0.5 记分下评级相等；decisive 口径：整条丢弃 ⇒ 无评级
    expect(report.bt.primary.ratings.x).toBeCloseTo(0, 9)
    expect(report.bt.decisive.fittedIds).toHaveLength(0)
    expect(report.bt.decisive.ratings).toEqual({})
  })

  it("渲染：含池大小、总局数、stall 判据、设计表与逐批目录", () => {
    const pairs = [{
      a: "x", b: "y", kind: "pool" as const, complete: true, missing: false, directions: 2,
      aWins: 12, bWins: 4, draws: 0, slots: 16, decisive: 16,
      aWinRate: 0.75, aWinRateDecisive: 0.75, deltaWR: 0.5, drawRate: 0,
      stall: classifyStall({ slots: 16, draws: 0, avgRoundsA: 6, avgRoundsB: 6 }),
      avgRounds: { aVsB: 6, bVsA: 6 },
      runs: { aVsB: "runs/x.vs.y", bVsA: "runs/y.vs.x" },
      warnings: [],
    }]
    const report = assemblePlanArenaReport({
      params: params({ gamesPerPairPerDirection: 8 }),
      nodes: [nodePlan("x", "Px", "off"), nodePlan("y", "Py", "econph")],
      pairings: [{ a: "x", b: "y", kind: "pool" }],
      pairs,
      guards: ["护栏一"],
      warnings: ["告警一"],
    })
    const md = renderPlanArenaMarkdown(report)
    expect(md).toContain("# plan:arena 报告（协议 v3")
    expect(md).toContain("池大小 K = 2")
    expect(md).toContain("总局数 = 16")
    expect(md).toContain("drawRate ≥ 50.0%")
    expect(md).toContain("分辨力设计表")
    expect(md).toContain("| 2 | 15pp |")
    expect(md).toContain("`runs/x.vs.y` + `runs/y.vs.x`")
    expect(md).toContain("护栏一")
    expect(md).toContain("告警一")
    expect(md).toContain("decisive（平局丢弃）")
    // F10：对比表标清 ΔWR 尺度与两种 CI（logistic 主口径 + δ 法参考）
    expect(md).toContain("ΔWR(A−B)†")
    expect(md).toContain("95% CI(A−B)†（logistic）")
    expect(md).toContain("95% CI（δ 法参考）‡")
    expect(md).toContain("logistic 反变换")
  })
})
