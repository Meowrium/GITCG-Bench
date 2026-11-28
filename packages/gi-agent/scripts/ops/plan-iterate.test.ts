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
 * plan-iterate 纯逻辑离线单测（2026-09-18 cross-pool 模式）：模式解析 / 池标签与计划命名
 * （anchor 模式文件名与 state 键**逐字节**旧形态）/ 证据目录映射与截断 / 失败降级（代际推进
 * 与阵容指纹）/ arena argv 装配与 seed 派生 / arena 报告读数行。
 *
 * 零子进程、零 LLM、零引擎：只测纯函数与 state 机推进判据（arena/batch 的子进程调用面不做
 * mock 集成）。文件顶部 import 即验证被 import 时不执行 CLI main（否则 vitest 无 --config
 * 参数会直接 exit 1，测试收集期即失败）。
 */

import { describe, expect, it } from "vitest"
import { deriveGameSeeds } from "@gi-tcg/core"
import { fnv1a } from "./tournament-config.js"
import type { SeedPoolRole, SeedPoolV1, SeedPoolsV1 } from "../../src/runtime/plan-oneshot/seed-pools.js"
import {
  anchorReflectKeyOf,
  applyDegradationRecords,
  arenaArgsOf,
  arenaIsUpToDate,
  arenaLineupFingerprintOf,
  arenaNodeRowsOf,
  arenaSeedOf,
  arenaTimeoutMsOf,
  clampMaxEvidenceDirs,
  crossPoolArenaKeyOf,
  crossPoolArenaLineupOf,
  crossPoolReflectKeyOf,
  normalizeIterateMode,
  planFileBaseName,
  poolLabelsOf,
  resolveEffectivePlanRound,
  selectCrossPoolEvidenceDirs,
  side0PairingsOf,
  side0RunDirNamesOf,
  truncateEvidenceDirs,
  iterateAuxReservationsOf,
  iterateBatchSeedAssignmentsOf,
  iterateSeedManifestOf,
  iterateSeedPoolAuditOf,
  type ArenaReportLite,
} from "./plan-iterate.js"

// ── 模式解析（缺省 anchor = 现状）────────────────────────────────────────

describe("normalizeIterateMode", () => {
  it("缺省/空串 = anchor（既有行为）", () => {
    expect(normalizeIterateMode(undefined)).toBe("anchor")
    expect(normalizeIterateMode("")).toBe("anchor")
    expect(normalizeIterateMode("anchor")).toBe("anchor")
  })

  it("cross-pool 显式开启", () => {
    expect(normalizeIterateMode("cross-pool")).toBe("cross-pool")
  })

  it("非法值返回 null（调用方打印 usage 并 exit 1；不静默回落 anchor）", () => {
    for (const bad of ["pool", "Anchor", "crosspool", "cross_pool", "cross-pool ", "cross-pool\n"]) {
      expect(normalizeIterateMode(bad)).toBeNull()
    }
  })
})

// ── 命名（anchor 旧形态逐字节不变）──────────────────────────────────────

describe("planFileBaseName / state 键", () => {
  it("anchor 模式文件名与旧形态逐字节一致", () => {
    expect(planFileBaseName("ctrl", 3, 2)).toBe("ctrl.d3.r2.json")
    expect(planFileBaseName("anchor", 0, 0)).toBe("anchor.d0.r0.json")
    expect(planFileBaseName("anchor", 7, 19)).toBe("anchor.d7.r19.json")
  })

  it("cross-pool 用 pool 占臂位（不与 ctrl/anchor 撞名）", () => {
    expect(planFileBaseName("pool", 1, 4)).toBe("pool.d1.r4.json")
    expect(planFileBaseName("pool", 0, 0)).not.toBe(planFileBaseName("ctrl", 0, 0))
  })

  it("anchor reflect 键逐字节旧形态", () => {
    expect(anchorReflectKeyOf("glm-5.3", 2, "anchor", 3)).toBe("reflect|glm-5.3|d2|anchor|r3")
    expect(anchorReflectKeyOf("m", 0, "ctrl", 1)).toBe("reflect|m|d0|ctrl|r1")
  })

  it("cross-pool 键与 anchor 键不同命名空间（可共存于同一 state.json 而不误判 done）", () => {
    const anchorKeys = new Set<string>()
    for (const arm of ["ctrl", "anchor"] as const) {
      for (let di = 0; di < 3; di++) for (let r = 1; r <= 2; r++) anchorKeys.add(anchorReflectKeyOf("m", di, arm, r))
    }
    for (let di = 0; di < 3; di++) for (let r = 1; r <= 2; r++) {
      expect(anchorKeys.has(crossPoolReflectKeyOf("m", di, r))).toBe(false)
    }
    expect(crossPoolReflectKeyOf("m", 1, 2)).toBe("reflect|pool|m|d1|r2")
    expect(crossPoolArenaKeyOf("m", 2)).toBe("arena|pool|m|r2")
    expect(crossPoolArenaKeyOf("m", 2).includes("d")).toBe(false)
  })
})

describe("poolLabelsOf / side0PairingsOf", () => {
  it("池标签 = d<di>，唯一且路径安全", () => {
    expect(poolLabelsOf(0)).toEqual([])
    expect(poolLabelsOf(1)).toEqual(["d0"])
    expect(poolLabelsOf(4)).toEqual(["d0", "d1", "d2", "d3"])
    for (const label of poolLabelsOf(8)) {
      expect(label).toMatch(/^[A-Za-z0-9._-]+$/)
    }
    expect(new Set(poolLabelsOf(4)).size).toBe(4)
  })

  it("anchor 模式的 side0 配对表与旧口径一致（arm 执舵的两个批）", () => {
    expect(side0PairingsOf("ctrl")).toEqual(["ctrl-ctrl", "ctrl-anchor"])
    expect(side0PairingsOf("anchor")).toEqual(["anchor-anchor", "anchor-ctrl"])
    // 每臂恒 2 目录：X-X 镜像 + X-对臂
    expect(side0PairingsOf("ctrl")).toHaveLength(2)
    expect(side0PairingsOf("anchor")).toHaveLength(2)
  })
})

// ── 证据目录映射与截断 ───────────────────────────────────────────────────

describe("side0RunDirNamesOf / truncateEvidenceDirs / selectCrossPoolEvidenceDirs", () => {
  const names = [
    "d1.vs.d0", "d0.vs.d2", "d0.vs.d1", "d10.vs.d0", "d0x.vs.d1", "d0.vs.d0", "d0.vs.",
    "configs", "d2.vs.d0",
  ]

  it("只取 <label>.vs.<非空> 且字典序排列", () => {
    expect(side0RunDirNamesOf(names, "d0")).toEqual(["d0.vs.d0", "d0.vs.d1", "d0.vs.d2"])
  })

  it("前缀不误吞（d10 / d0x 不算 d0 的配对）", () => {
    expect(side0RunDirNamesOf(names, "d1")).toEqual(["d1.vs.d0"])
    expect(side0RunDirNamesOf(names, "d10")).toEqual(["d10.vs.d0"])
    expect(side0RunDirNamesOf(names, "d0")).not.toContain("d10.vs.d0")
    expect(side0RunDirNamesOf(names, "d0")).not.toContain("d0x.vs.d1")
  })

  it("空名尾（d0.vs.）与不相关条目被排除", () => {
    expect(side0RunDirNamesOf(["d0.vs.", "d0.vs.d1"], "d0")).toEqual(["d0.vs.d1"])
    expect(side0RunDirNamesOf(["d0.vs.d1"], "d9")).toEqual([])
  })

  it("截断：按字典序保留前 N、丢弃尾部", () => {
    const dirs = ["/r/d0.vs.d2", "/r/d0.vs.d0", "/r/d0.vs.d1"]
    expect(truncateEvidenceDirs(dirs, 2)).toEqual({ kept: ["/r/d0.vs.d0", "/r/d0.vs.d1"], dropped: ["/r/d0.vs.d2"] })
    expect(truncateEvidenceDirs(dirs, 3)).toEqual({ kept: ["/r/d0.vs.d0", "/r/d0.vs.d1", "/r/d0.vs.d2"], dropped: [] })
    expect(truncateEvidenceDirs(dirs, 9).dropped).toEqual([])
  })

  it("上限缺省/非法（< 1）不截断（防御口径）", () => {
    const dirs = ["/r/b", "/r/a"]
    expect(truncateEvidenceDirs(dirs, 0).kept).toEqual(["/r/a", "/r/b"])
    expect(truncateEvidenceDirs(dirs, Number.NaN).kept).toEqual(["/r/a", "/r/b"])
  })

  it("上限旗标解析：缺省 3 / 非法回落 3 / 钳 1-64", () => {
    expect(clampMaxEvidenceDirs(undefined)).toBe(3)
    expect(clampMaxEvidenceDirs("1")).toBe(1)
    expect(clampMaxEvidenceDirs("5")).toBe(5)
    for (const bad of ["0", "-1", "abc", "1.5", ""]) expect(clampMaxEvidenceDirs(bad)).toBe(3)
    expect(clampMaxEvidenceDirs("999")).toBe(64)
  })

  it("selectCrossPoolEvidenceDirs = 过滤 + join(runsRoot) + 截断", () => {
    const runsRoot = "D:/out/arena/m/r1/runs"
    const got = selectCrossPoolEvidenceDirs(runsRoot, "d0", names, 2)
    expect(got.kept).toEqual([
      `${runsRoot}/d0.vs.d0`,
      `${runsRoot}/d0.vs.d1`,
    ])
    expect(got.dropped).toEqual([`${runsRoot}/d0.vs.d2`])
  })
})

// ── 降级口径（失败隔离：沿用上一代计划参赛 + degraded 留痕）─────────────

describe("resolveEffectivePlanRound", () => {
  it("请求代可用 ⇒ 原代、不降级", () => {
    expect(resolveEffectivePlanRound([0, 1, 2], 2)).toEqual({ round: 2, degraded: false })
    expect(resolveEffectivePlanRound([0, 2], 2)).toEqual({ round: 2, degraded: false })
  })

  it("请求代缺失 ⇒ 回落 ≤ 请求的最大可用代 + degraded", () => {
    expect(resolveEffectivePlanRound([0, 1], 2)).toEqual({ round: 1, degraded: true })
    expect(resolveEffectivePlanRound([0], 3)).toEqual({ round: 0, degraded: true })
    expect(resolveEffectivePlanRound([0, 1, 3], 2)).toEqual({ round: 1, degraded: true })
  })

  it("无任何 ≤ 请求的可用代 ⇒ null（该卡组无计划可参赛，不是降级）", () => {
    expect(resolveEffectivePlanRound([], 2)).toBeNull()
    expect(resolveEffectivePlanRound([3, 4], 2)).toBeNull()
  })

  it("非法代号被忽略（不参与 max）", () => {
    expect(resolveEffectivePlanRound([0, Number.NaN, 1.5], 2)).toEqual({ round: 0, degraded: true })
  })
})

describe("crossPoolArenaLineupOf / 阵容指纹 / state 机推进", () => {
  const labels = ["d0", "d1", "d2"]
  const planFileOf = (label: string, round: number): string => `/p/${label}.r${round}.json`

  it("全部就绪 ⇒ 无降级无缺失，entries 保持 labels 序", () => {
    const lineup = crossPoolArenaLineupOf({
      labels, requestedRound: 2,
      availableRoundsOf: () => [0, 1, 2],
      planFileOf,
    })
    expect(lineup.entries).toEqual([
      { label: "d0", planFile: "/p/d0.r2.json", effectiveRound: 2 },
      { label: "d1", planFile: "/p/d1.r2.json", effectiveRound: 2 },
      { label: "d2", planFile: "/p/d2.r2.json", effectiveRound: 2 },
    ])
    expect(lineup.degraded).toEqual([])
    expect(lineup.missing).toEqual([])
    expect(arenaLineupFingerprintOf(lineup.entries)).toBe("d0=2,d1=2,d2=2")
  })

  it("reflect 失败单元沿用上一代计划参赛（不中止本轮），缺计划单元进 missing", () => {
    const avail: Record<string, number[]> = { d0: [0, 1, 2], d1: [0, 1], d2: [] }
    const lineup = crossPoolArenaLineupOf({
      labels, requestedRound: 2,
      availableRoundsOf: (l) => avail[l] ?? [],
      planFileOf,
    })
    expect(lineup.entries).toEqual([
      { label: "d0", planFile: "/p/d0.r2.json", effectiveRound: 2 },
      { label: "d1", planFile: "/p/d1.r1.json", effectiveRound: 1 },
    ])
    expect(lineup.degraded).toEqual([{ label: "d1", effectiveRound: 1, requestedRound: 2 }])
    expect(lineup.missing).toEqual(["d2"])
    expect(arenaLineupFingerprintOf(lineup.entries)).toBe("d0=2,d1=1")
  })

  it("降级随代际传递：同一卡组连续失败 ⇒ 一直用同一代计划（基准树不漂移）", () => {
    const avail: Record<string, number[]> = { d0: [0, 1, 2, 3], d1: [0] }
    const at = (round: number) => crossPoolArenaLineupOf({
      labels: ["d0", "d1"], requestedRound: round, availableRoundsOf: (l) => avail[l] ?? [], planFileOf,
    })
    expect(at(1).entries[1]).toEqual({ label: "d1", planFile: "/p/d1.r0.json", effectiveRound: 0 })
    expect(at(3).entries[1]).toEqual({ label: "d1", planFile: "/p/d1.r0.json", effectiveRound: 0 })
    // d1 的 reflect 基准树 = 「上一轮实际参赛代」= 0（而非请求的 2）——降级链不断裂
    expect(resolveEffectivePlanRound(avail.d1!, 2)!.round).toBe(0)
  })

  it("补跑 reflect 成功 ⇒ 回到新代（指纹变化 ⇒ arena 需重跑）", () => {
    const before = crossPoolArenaLineupOf({ labels: ["d0", "d1"], requestedRound: 2, availableRoundsOf: (l) => (l === "d0" ? [0, 1, 2] : [0]), planFileOf })
    const after = crossPoolArenaLineupOf({ labels: ["d0", "d1"], requestedRound: 2, availableRoundsOf: (l) => (l === "d0" ? [0, 1, 2] : [0, 1, 2]), planFileOf })
    const fpBefore = arenaLineupFingerprintOf(before.entries)
    const fpAfter = arenaLineupFingerprintOf(after.entries)
    expect(fpBefore).toBe("d0=2,d1=0")
    expect(fpAfter).toBe("d0=2,d1=2")
    expect(arenaIsUpToDate(true, fpBefore, fpAfter)).toBe(false)
  })
})

describe("arenaIsUpToDate", () => {
  it("done 且指纹一致才复用旧读数", () => {
    expect(arenaIsUpToDate(true, "d0=1,d1=1", "d0=1,d1=1")).toBe(true)
    expect(arenaIsUpToDate(true, "d0=1,d1=0", "d0=1,d1=1")).toBe(false)
    expect(arenaIsUpToDate(false, "d0=1,d1=1", "d0=1,d1=1")).toBe(false)
    expect(arenaIsUpToDate(true, undefined, "d0=1,d1=1")).toBe(false)
  })
})

describe("applyDegradationRecords", () => {
  const t0 = "2026-09-18T00:00:00.000Z"
  const existing = {
    "arena|pool|m|r1|d1": { requestedRound: 1, effectiveRound: 0, at: t0 },
    "arena|pool|m|r2|d1": { requestedRound: 2, effectiveRound: 0, at: t0 },
  }

  it("写入本 arena 的降级项，清掉同 key 下已消失的旧痕（reflect 补跑成功）", () => {
    const out = applyDegradationRecords(existing, "arena|pool|m|r2", [], "2026-09-18T01:00:00.000Z")
    expect(out).toEqual({ "arena|pool|m|r1|d1": existing["arena|pool|m|r1|d1"] })
  })

  it("键 = <arenaKey>|<label>，不改入参（纯）", () => {
    const out = applyDegradationRecords(existing, "arena|pool|m|r3", [{ label: "d0", effectiveRound: 2, requestedRound: 3 }], "T")
    expect(out["arena|pool|m|r3|d0"]).toEqual({ requestedRound: 3, effectiveRound: 2, at: "T" })
    expect(existing["arena|pool|m|r2|d1"]).toEqual({ requestedRound: 2, effectiveRound: 0, at: t0 })
    expect(Object.keys(out).sort()).toEqual(["arena|pool|m|r1|d1", "arena|pool|m|r2|d1", "arena|pool|m|r3|d0"])
  })
})

// ── arena 调用面（argv / seed / 超时）────────────────────────────────────

describe("arenaArgsOf", () => {
  const args = arenaArgsOf({
    candidates: [
      { label: "d0", planFile: "D:\\out\\plans\\m\\pool.d0.r1.json" },
      { label: "d1", planFile: "D:/out/plans/m/pool.d1.r1.json" },
    ],
    games: 8,
    seedBase: 123456,
    outDir: "D:\\out\\arena\\m\\r1",
    concurrency: 4,
    gameVersion: "v6.3.0",
  })

  it("候选序 = 池标签序；路径规范成正斜杠（MSYS/ENOENT 坑）", () => {
    expect(args.slice(0, 4)).toEqual([
      "--candidate", "d0=D:/out/plans/m/pool.d0.r1.json",
      "--candidate", "d1=D:/out/plans/m/pool.d1.r1.json",
    ])
    expect(args).toContain("D:/out/arena/m/r1")
    expect(args.some((a) => a.includes("\\"))).toBe(false)
  })

  it("games/seed/out/concurrency/版本钉扎/lean trace 全部显式传入", () => {
    expect(args).toContain("--games")
    expect(args[args.indexOf("--games") + 1]).toBe("8")
    expect(args[args.indexOf("--seed-base") + 1]).toBe("123456")
    expect(args[args.indexOf("--concurrency") + 1]).toBe("4")
    expect(args[args.indexOf("--game-version") + 1]).toBe("v6.3.0")
    expect(args[args.indexOf("--trace-signatures") + 1]).toBe("lean")
  })

  it("恒带 --allow-opponent-mismatch（跨牌表池必拦守卫；警告语义在调用方日志保留）", () => {
    expect(args.filter((a) => a === "--allow-opponent-mismatch")).toHaveLength(1)
    expect(args).not.toContain("--opponent-deck-code")
  })
})

describe("arenaSeedOf", () => {
  it("同族派生：落在 [seedBase, seedBase+100000) 且确定性", () => {
    const seed = 42071001
    for (const [model, round] of [["glm-5.3", 1], ["deepseek-v4", 7]] as const) {
      const s = arenaSeedOf(seed, model, round)
      expect(s).toBe(arenaSeedOf(seed, model, round))
      expect(s).toBeGreaterThanOrEqual(seed)
      expect(s).toBeLessThan(seed + 100_000)
      // 逐字钉住派生坐标（改动 parts 会改变跨 seed 梯可比性）
      expect(s).toBe(seed + (fnv1a(`iterate-arena|${model}|${round}`) % 100_000))
    }
  })

  it("跨模型/跨轮互不相同（同池不同轮的读数不共享对局）", () => {
    const seed = 1000
    const seeds = new Set([
      arenaSeedOf(seed, "a", 1), arenaSeedOf(seed, "a", 2),
      arenaSeedOf(seed, "b", 1), arenaSeedOf(seed, "b", 2),
    ])
    expect(seeds.size).toBe(4)
  })
})

describe("arenaTimeoutMsOf", () => {
  const H = 60 * 60 * 1000
  it("超时 = 配对批数 × 单批预算（钳 1×–24×）", () => {
    expect(arenaTimeoutMsOf(2, H)).toBe(2 * H)
    expect(arenaTimeoutMsOf(3, H)).toBe(6 * H)
    expect(arenaTimeoutMsOf(4, H)).toBe(12 * H)
    expect(arenaTimeoutMsOf(8, H)).toBe(24 * H)
  })

  it("下限 = 单批预算（1 卡组退化口径也不小于一个批）", () => {
    expect(arenaTimeoutMsOf(1, H)).toBe(2 * H)
    expect(arenaTimeoutMsOf(0, H)).toBe(2 * H)
  })
})

// ── 读数行（arena report → 汇总表）──────────────────────────────────────

describe("arenaNodeRowsOf", () => {
  const report: ArenaReportLite = {
    nodes: [{ id: "d0", planId: "p0" }, { id: "d1", planId: "p1" }, { id: "d2" }],
    nodeReadings: [
      { id: "d0", winRate: 0.6, draws: 2, decisiveShare: 0.8, stallShare: 0, games: 10 },
      { id: "d1", winRate: 0.4, draws: 0, decisiveShare: 1, stallShare: 0.5, games: 10 },
    ],
    bt: {
      primary: {
        anchorId: "d0",
        ratings: { d0: 0, d1: -0.5 },
        ratingStandardErrors: { d0: 0, d1: 0.2 },
        ratingsElo: { d0: 0, d1: -86.9 },
        unrateableIds: ["d2"],
        disconnectedIds: [],
      },
    },
  }

  it("节点序 = report.nodes 序；读数按 id 对齐", () => {
    const rows = arenaNodeRowsOf(report)
    expect(rows.map((r) => r.label)).toEqual(["d0", "d1", "d2"])
    expect(rows[0]).toEqual({
      label: "d0", planId: "p0", rating: 0, se: 0, elo: 0,
      winRate: 0.6, draws: 2, decisiveShare: 0.8, stallShare: 0, games: 10, unrateable: false,
    })
    expect(rows[1]).toMatchObject({ planId: "p1", rating: -0.5, se: 0.2, elo: -86.9, winRate: 0.4, stallShare: 0.5 })
  })

  it("不可识别节点 ⇒ null 评级（**不得读作 0**）、缺读数按 0/null 兜底", () => {
    const d2 = arenaNodeRowsOf(report)[2]!
    expect(d2.unrateable).toBe(true)
    expect(d2.rating).toBeNull()
    expect(d2.se).toBeNull()
    expect(d2.elo).toBeNull()
    expect(d2.winRate).toBeNull()
    expect(d2.games).toBe(0)
    expect(d2.planId).toBe("")
  })

  it("不连通节点同样不给评级", () => {
    const rep: ArenaReportLite = {
      ...report,
      bt: { primary: { ...report.bt.primary, disconnectedIds: ["d1"] } },
    }
    expect(arenaNodeRowsOf(rep)[1]!.rating).toBeNull()
    expect(arenaNodeRowsOf(rep)[1]!.unrateable).toBe(true)
  })

  it("空报告不抛（arena 未出产物时调用方已按 existsSync 过滤，此处只兜底）", () => {
    const empty = { nodes: [], nodeReadings: [], bt: { primary: { anchorId: null, ratings: {}, ratingStandardErrors: {}, ratingsElo: {}, unrateableIds: [], disconnectedIds: [] } } } as ArenaReportLite
    expect(arenaNodeRowsOf(empty)).toEqual([])
  })
})

// ── A5：种子池接线（M126；纯函数，零子进程）──────────────────────────────

const FROZEN_AT = "2026-11-09T00:00:00.000Z"

function poolOf(id: string, role: SeedPoolRole, round: number, rawSeeds: number[]): SeedPoolV1 {
  return {
    id,
    role,
    round,
    rawSeeds,
    derivedSeeds: rawSeeds.map((seed) => deriveGameSeeds(seed)),
    visibleArtifacts: [],
  }
}

/** 合成池配置：V_1..V_n；可选 E_1；E_r = V_{r-1}（r≥2）并声明轮换 */
function seedPoolsFixture(options: { rounds: number; seedsPerRound: number; withE1?: boolean }): SeedPoolsV1 {
  const ratingRawSeeds: number[][] = []
  for (let round = 1; round <= options.rounds; round++) {
    ratingRawSeeds.push(Array.from({ length: options.seedsPerRound }, (_, index) => 1_000_000 * round + index))
  }
  const pools: SeedPoolV1[] = ratingRawSeeds.map((seeds, index) => poolOf("V_" + String(index + 1), "rating", index + 1, seeds))
  if (options.withE1 === true) pools.push(poolOf("E_1", "evidence", 1, [...(ratingRawSeeds[0] ?? [])]))
  const rotation: Array<{ round: number; evidencePoolId: string; ratingPoolId: string }> = []
  for (let round = 2; round <= options.rounds; round++) {
    pools.push(poolOf("E_" + String(round), "evidence", round, [...(ratingRawSeeds[round - 2] ?? [])]))
    rotation.push({ round, evidencePoolId: "E_" + String(round), ratingPoolId: "V_" + String(round - 1) })
  }
  return { schema: "seed-pools/1", deriveVersion: 1, frozenAt: FROZEN_AT, pools, rotation }
}

describe("A5 iterateBatchSeedAssignmentsOf（逐轮逐格池切片）", () => {
  const batchKeys = ["batch|m|d0|r1|ctrl-ctrl", "batch|m|d0|r1|ctrl-anchor", "batch|m|d1|r1|ctrl-ctrl", "batch|m|d1|r1|ctrl-anchor"]

  it("每批拿到 K 个 seed；同轮各批互不重叠且并集 = 池清单的一段", () => {
    const seedPools = seedPoolsFixture({ rounds: 2, seedsPerRound: 16 })
    const assignments = iterateBatchSeedAssignmentsOf({ seedPools, round: 1, batchKeys, seedsPerBatch: 4 })
    expect(assignments.map((a) => a.batchKey)).toEqual([...batchKeys].sort())
    for (const assignment of assignments) expect(assignment.seeds).toHaveLength(4)
    const all = assignments.flatMap((a) => a.seeds)
    expect(new Set(all).size).toBe(all.length)
    expect([...all].sort((x, y) => x - y)).toEqual(Array.from({ length: 16 }, (_, i) => 1_000_000 + i))
  })

  it("跨轮不复用同一 seed（消除每轮同一 seedBase）", () => {
    const seedPools = seedPoolsFixture({ rounds: 2, seedsPerRound: 16 })
    const round1 = iterateBatchSeedAssignmentsOf({ seedPools, round: 1, batchKeys, seedsPerBatch: 4 }).flatMap((a) => a.seeds)
    const round2 = iterateBatchSeedAssignmentsOf({ seedPools, round: 2, batchKeys, seedsPerBatch: 4 }).flatMap((a) => a.seeds)
    expect(round1.filter((seed) => round2.includes(seed))).toEqual([])
  })

  it("确定性：同输入两次结果逐字节相同（幂等续跑不换种子）", () => {
    const seedPools = seedPoolsFixture({ rounds: 1, seedsPerRound: 8 })
    const first = iterateBatchSeedAssignmentsOf({ seedPools, round: 1, batchKeys, seedsPerBatch: 2 })
    const second = iterateBatchSeedAssignmentsOf({ seedPools, round: 1, batchKeys, seedsPerBatch: 2 })
    expect(second).toEqual(first)
  })

  it("池标签与 seedBase：seedBase = 本批首个 seed，pool 恒为 rating", () => {
    const seedPools = seedPoolsFixture({ rounds: 1, seedsPerRound: 8 })
    for (const assignment of iterateBatchSeedAssignmentsOf({ seedPools, round: 1, batchKeys, seedsPerBatch: 2 })) {
      expect(assignment.seedPool.pool).toBe("rating")
      expect(assignment.seedPool.poolId).toBe("V_1")
      expect(assignment.seedPool.deriveVersion).toBe(1)
      expect(assignment.seedPool.frozenAt).toBe(FROZEN_AT)
      expect(assignment.seedBase).toBe(assignment.seeds[0])
    }
  })

  it("容量不足 ⇒ 抛错（fail-fast，不静默退化到 seedBase 梯）", () => {
    const seedPools = seedPoolsFixture({ rounds: 1, seedsPerRound: 4 })
    expect(() => iterateBatchSeedAssignmentsOf({ seedPools, round: 1, batchKeys, seedsPerBatch: 4 })).toThrow(/raw seed/)
  })
})

describe("A5 iterateSeedPoolAuditOf（开跑前审计）", () => {
  const base = { rounds: 2, batchCount: 4, seedsPerBatch: 4, seed: 424242, models: ["m1"], decks: 2 }

  it("cross-pool 模式 ⇒ 报错（arena 种子由 plan:arena 内部派生，不接受池清单）", () => {
    const audit = iterateSeedPoolAuditOf({ ...base, seedPools: seedPoolsFixture({ rounds: 2, seedsPerRound: 16 }), mode: "cross-pool" })
    expect(audit.errors.join("\n")).toContain("只接 anchor")
  })

  it("anchor 模式且容量/E_r 齐备 ⇒ 无错误", () => {
    const audit = iterateSeedPoolAuditOf({ ...base, seedPools: seedPoolsFixture({ rounds: 2, seedsPerRound: 16 }), mode: "anchor" })
    expect(audit.errors).toEqual([])
  })

  it("缺 E_1 ⇒ 只报警告（r=1 证据来自 base-run，无法核对）", () => {
    const audit = iterateSeedPoolAuditOf({ ...base, seedPools: seedPoolsFixture({ rounds: 2, seedsPerRound: 16 }), mode: "anchor" })
    expect(audit.warnings.join("\n")).toContain("E_1")
    const withE1 = iterateSeedPoolAuditOf({
      ...base,
      seedPools: seedPoolsFixture({ rounds: 2, seedsPerRound: 16, withE1: true }),
      mode: "anchor",
    })
    expect(withE1.warnings).toEqual([])
  })

  it("容量不足 / 缺 V_r ⇒ 报错并指出代次", () => {
    const audit = iterateSeedPoolAuditOf({ ...base, seedPools: seedPoolsFixture({ rounds: 2, seedsPerRound: 8 }), mode: "anchor" })
    expect(audit.errors.join("\n")).toContain("V_1")
    const missingRound = iterateSeedPoolAuditOf({ ...base, rounds: 3, seedPools: seedPoolsFixture({ rounds: 2, seedsPerRound: 16 }), mode: "anchor" })
    expect(missingRound.errors.join("\n")).toContain("V_3")
  })

  it("缺 E_r（r≥2）⇒ 报错（reflect 证据要求 E_r）", () => {
    const seedPools = seedPoolsFixture({ rounds: 2, seedsPerRound: 16 })
    const withoutE2: SeedPoolsV1 = { ...seedPools, pools: seedPools.pools.filter((pool) => pool.id !== "E_2") }
    const audit = iterateSeedPoolAuditOf({ ...base, seedPools: withoutE2, mode: "anchor" })
    expect(audit.errors.join("\n")).toContain("E_2")
  })
})

describe("A5 iterateAuxReservationsOf（编排侧预留）", () => {
  it("每 (model, deck, arm, round) 一个预留且 label 唯一", () => {
    const reservations = iterateAuxReservationsOf({ seed: 424242, models: ["m1", "m2"], decks: 2, rounds: 3 })
    expect(reservations).toHaveLength(2 * 2 * 2 * 3)
    expect(new Set(reservations.map((r) => r.label)).size).toBe(reservations.length)
    for (const reservation of reservations) expect(reservation.seeds).toHaveLength(1)
  })
})

describe("A5 iterateSeedManifestOf（A4 用的稳定清单）", () => {
  const batchKeys = ["batch|m1|d0|r1|ctrl-ctrl", "batch|m1|d0|r1|ctrl-anchor"]

  it("逐轮 schedule：r=1 evidence 为 null；r≥2 evidence = E_r 且 rawSeeds = V_{r-1}", () => {
    const seedPools = seedPoolsFixture({ rounds: 2, seedsPerRound: 8 })
    const manifest = iterateSeedManifestOf({
      seedPools,
      seedPoolsFile: "pools.json",
      gameVersion: "v6.6.0",
      models: ["m1"],
      decks: 1,
      gamesPerMatch: 4,
      rounds: 2,
      roundBatchKeys: [batchKeys, batchKeys],
    })
    expect(manifest.schema).toBe("plan-iterate-seed-manifest/1")
    expect(manifest.schedule).toHaveLength(2)
    expect(manifest.schedule[0]!.evidence).toBeNull()
    expect(manifest.schedule[0]!.rating.poolId).toBe("V_1")
    expect(manifest.schedule[1]!.evidence?.poolId).toBe("E_2")
    expect(manifest.schedule[1]!.evidence?.rawSeeds).toEqual(manifest.schedule[0]!.rating.rawSeeds)
    expect(manifest.source).toEqual({ seedPoolsFile: "pools.json", deriveVersion: 1, frozenAt: FROZEN_AT })
  })

  it("batches 按 batchKey 码位序、seeds 与切片一致；清单与分配函数同源", () => {
    const seedPools = seedPoolsFixture({ rounds: 1, seedsPerRound: 8 })
    const manifest = iterateSeedManifestOf({
      seedPools,
      seedPoolsFile: "pools.json",
      gameVersion: "v6.6.0",
      models: ["m1"],
      decks: 1,
      gamesPerMatch: 4,
      rounds: 1,
      roundBatchKeys: [batchKeys],
    })
    const batches = manifest.schedule[0]!.batches
    expect(batches.map((b) => b.batchKey)).toEqual([...batchKeys].sort())
    expect(batches).toEqual(iterateBatchSeedAssignmentsOf({ seedPools, round: 1, batchKeys, seedsPerBatch: 4 }))
    expect(manifest.notes.length).toBeGreaterThan(0)
  })
})
