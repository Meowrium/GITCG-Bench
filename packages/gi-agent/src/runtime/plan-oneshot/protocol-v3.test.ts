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
 * protocol-v3 单测（P1-1）：① 调度（池内全配对 / 参考桥 / 镜像 null 告警 / 重复 id 报错）；
 * ② 参考归属守卫（未声明臂 / 同源臂 / 同 planId 三种拦截 + 放行开关）；
 * ③ stall 表型判据（draw-dominated / round-cap / 打满但分胜负不算 stall）；
 * ④ 配对读数（协议 v2 记分 + 0.5 记分 + 全平局 ΔWR=null + 缺一个方向不当 0 胜 + 两方向全缺不进 BT）；
 * ⑤ BT（MM 拟合对已知强弱的排序 / 平局半胜 vs decisive / 全平局不连通 ⇒ SE=null / 零局数节点不给评级 /
 *    锚定与对比 SE 的解析式核对 / 收敛与确定性）；
 * ⑥ 分辨力解析式与设计表（se = √(1/(K·g·w))，与直接二项式换算逐位对账）；
 * ⑥b 对比读数的尺度统一（F10 勘误：`deltaWRpp` = 文档 ΔWR 全尺度、`ci95` 用 logistic 反变换）；
 * ⑦ 渲染（表格含 stall 与分辨力列）。
 *
 * 数据全部手工构造（合成 summary / 观测），不依赖 output/ 与真实对局。
 */

import { describe, expect, it } from "vitest"
import {
  ARENA_BT_DEFAULTS,
  ARENA_GUARDS,
  DEFAULT_MAX_ROUNDS,
  buildRoundRobinSchedule,
  classifyStall,
  contrastReadingOf,
  fitBradleyTerry,
  guardArenaNodes,
  logit,
  logistic,
  normalQuantile,
  pairingReadingOf,
  renderArenaNodeTable,
  renderArenaPairingTable,
  renderBtContrastTable,
  renderBtRatingTable,
  requiredGamesPerDirection,
  resolvabilityOf,
  roundRobinContrastSe,
  roundRobinDesignTable,
  summarizeArenaNodes,
  targetThetaOf,
  winVarianceAtTarget,
  wilsonIntervalOf,
  type ArenaBatchSummaryLike,
  type ArenaNode,
  type ArenaPairReading,
} from "./protocol-v3.js"

// ── 最小构造器 ────────────────────────────────────────────────────────

function node(id: string, kind: "candidate" | "reference", extra: Partial<ArenaNode> = {}): ArenaNode {
  return { id, kind, ...extra }
}

function summary(partial: Partial<ArenaBatchSummaryLike> & { planId?: string }): ArenaBatchSummaryLike {
  return {
    planId: partial.planId ?? "p",
    games: partial.games ?? 16,
    wins: partial.wins ?? 8,
    losses: partial.losses ?? 8,
    draws: partial.draws ?? 0,
    avgRounds: partial.avgRounds ?? 5,
  }
}

function reading(partial: Partial<ArenaPairReading> & { a: string; b: string }): ArenaPairReading {
  return {
    kind: "pool",
    complete: true,
    missing: false,
    directions: 2,
    aWins: 0, bWins: 0, draws: 0, slots: 0, decisive: 0,
    aWinRate: null, aWinRateDecisive: null, deltaWR: null, drawRate: null,
    stall: classifyStall({ slots: 0, draws: 0 }),
    avgRounds: { aVsB: null, bVsA: null },
    runs: { aVsB: "r/a", bVsA: "r/b" },
    warnings: [],
    ...partial,
  }
}

// ── ① 调度 ────────────────────────────────────────────────────────────

describe("协议 v3：round-robin 调度", () => {
  it("候选池两两全配对（K=4 ⇒ 6 条），无参考时不产生参考配对", () => {
    const s = buildRoundRobinSchedule([node("a", "candidate"), node("b", "candidate"), node("c", "candidate"), node("d", "candidate")])
    expect(s.poolSize).toBe(4)
    expect(s.pairings).toHaveLength(6)
    expect(s.pairings.every((p) => p.kind === "pool")).toBe(true)
    expect(s.referenceIds).toEqual([])
    expect(s.pairings.map((p) => `${p.a}-${p.b}`)).toEqual(["a-b", "a-c", "a-d", "b-c", "b-d", "c-d"])
    expect(s.warnings.some((w) => w.includes("无外部参考"))).toBe(true)
  })

  it("有参考时：每个候选与每个参考各一条 + 参考之间桥接", () => {
    const s = buildRoundRobinSchedule([
      node("a", "candidate"), node("b", "candidate"),
      node("ref1", "reference"), node("ref2", "reference"),
    ])
    expect(s.pairings.filter((p) => p.kind === "pool")).toHaveLength(1)
    expect(s.pairings.filter((p) => p.kind === "reference")).toHaveLength(4)
    expect(s.pairings.filter((p) => p.kind === "reference-bridge")).toHaveLength(1)
    expect(s.poolSize).toBe(2)
    expect(s.referenceIds).toEqual(["ref1", "ref2"])
  })

  it("includeReferenceBridge=false 时不产生参考间桥接", () => {
    const s = buildRoundRobinSchedule(
      [node("a", "candidate"), node("ref1", "reference"), node("ref2", "reference")],
      { includeReferenceBridge: false },
    )
    expect(s.pairings.filter((p) => p.kind === "reference-bridge")).toHaveLength(0)
  })

  it("镜像 null 节点（同 planId 全在候选池）⇒ warning 而非报错", () => {
    const s = buildRoundRobinSchedule([
      node("n1", "candidate", { planId: "same" }),
      node("n2", "candidate", { planId: "same" }),
    ])
    expect(s.warnings.some((w) => w.includes("镜像 null 节点"))).toBe(true)
  })

  it("参考与候选同 planId ⇒ 单独告警（不是镜像 null 措辞）", () => {
    const s = buildRoundRobinSchedule([
      node("a", "candidate", { planId: "same" }),
      node("r", "reference", { planId: "same" }),
    ])
    expect(s.warnings.some((w) => w.includes("共享 planId") && w.includes("参考与被测池同树"))).toBe(true)
    expect(s.warnings.some((w) => w.includes("镜像 null 节点"))).toBe(false)
  })

  it("重复 id / 无候选 / 节点不足 ⇒ 抛错", () => {
    expect(() => buildRoundRobinSchedule([node("a", "candidate"), node("a", "candidate")])).toThrow(/id 重复/)
    expect(() => buildRoundRobinSchedule([node("r", "reference")])).toThrow(/至少需要 1 个 --candidate/)
    expect(() => buildRoundRobinSchedule([node("a", "candidate")])).toThrow(/至少需要 2 个节点/)
  })

  it("调度确定性：输入顺序相同 ⇒ 输出逐字段相同", () => {
    const nodes = [node("a", "candidate"), node("b", "candidate"), node("r", "reference")]
    expect(JSON.stringify(buildRoundRobinSchedule(nodes))).toBe(JSON.stringify(buildRoundRobinSchedule(nodes)))
  })
})

// ── ② 参考归属守卫（§6.4）─────────────────────────────────────────────

describe("协议 v3：参考树归属守卫", () => {
  it("参考未声明臂 ⇒ 报错；放行开关降级为 warning", () => {
    const nodes = [node("a", "candidate", { arm: "off", planId: "x" }), node("r", "reference", { planId: "y" })]
    expect(guardArenaNodes(nodes).errors.some((e) => e.includes("未声明归属臂"))).toBe(true)
    expect(guardArenaNodes(nodes, { allowUnverifiedReferenceArm: true }).errors).toHaveLength(0)
    expect(guardArenaNodes(nodes, { allowUnverifiedReferenceArm: true }).warnings.some((w) => w.includes("放行"))).toBe(true)
  })

  it("参考与被测候选同源臂 ⇒ 报错（v2 的核心缺陷）", () => {
    const nodes = [
      node("a", "candidate", { arm: "off", planId: "x" }),
      node("r", "reference", { arm: "off", planId: "y" }),
    ]
    expect(guardArenaNodes(nodes).errors.some((e) => e.includes("同源臂"))).toBe(true)
  })

  it("参考与候选是同一棵树（同 planId）⇒ 报错，即便臂不同", () => {
    const nodes = [
      node("a", "candidate", { arm: "off", planId: "same" }),
      node("r", "reference", { arm: "econph", planId: "same" }),
    ]
    expect(guardArenaNodes(nodes).errors.some((e) => e.includes("同一棵树"))).toBe(true)
  })

  it("合法参考（异源臂 + 异 planId）⇒ 无错；候选未声明臂时记 warning", () => {
    const ok = [
      node("a", "candidate", { arm: "econph", planId: "x" }),
      node("r", "reference", { arm: "off", planId: "y" }),
    ]
    expect(guardArenaNodes(ok).errors).toHaveLength(0)
    const noArm = [node("a", "candidate", { planId: "x" }), node("r", "reference", { arm: "off", planId: "y" })]
    expect(guardArenaNodes(noArm).errors).toHaveLength(0)
    expect(guardArenaNodes(noArm).warnings.some((w) => w.includes("未声明归属臂"))).toBe(true)
  })

  it("两个参考同 planId ⇒ warning；单参考不触发", () => {
    const nodes = [
      node("a", "candidate", { arm: "off", planId: "x" }),
      node("r1", "reference", { arm: "nn", planId: "s" }),
      node("r2", "reference", { arm: "nn", planId: "s" }),
    ]
    expect(guardArenaNodes(nodes).warnings.some((w) => w.includes("桥接无新增信息"))).toBe(true)
  })
})

// ── ③ stall 表型 ──────────────────────────────────────────────────────

describe("协议 v3：stall 表型判据", () => {
  it("draw-dominated：平局率 ≥ 50%", () => {
    const v = classifyStall({ slots: 16, draws: 16, avgRoundsA: 15, avgRoundsB: 15 })
    expect(v.stall).toBe(true)
    expect(v.reasons).toContain("draw-dominated")
    expect(v.reasons).toContain("round-cap")
    expect(v.detail).toContain("stall[draw-dominated+round-cap]")
  })

  it("阈值边界：恰好 50% 命中，49% 不命中", () => {
    expect(classifyStall({ slots: 100, draws: 50, avgRoundsA: 5, avgRoundsB: 5 }).stall).toBe(true)
    expect(classifyStall({ slots: 100, draws: 49, avgRoundsA: 5, avgRoundsB: 5 }).stall).toBe(false)
  })

  it("round-cap 需要 draws > 0：打满 15 回合但分出胜负 ⇒ 不算 stall", () => {
    expect(classifyStall({ slots: 16, draws: 0, avgRoundsA: 15, avgRoundsB: 15 }).stall).toBe(false)
    expect(classifyStall({ slots: 16, draws: 1, avgRoundsA: 15, avgRoundsB: 15 }).reasons).toContain("round-cap")
  })

  it("回合比阈值可调；缺 avgRounds 时该腿不判定", () => {
    const v = classifyStall({ slots: 16, draws: 2, avgRoundsA: 12, avgRoundsB: null, options: { roundCapRatio: 0.8 } })
    expect(v.reasons).toContain("round-cap")
    expect(v.roundRatioB).toBeNull()
    expect(classifyStall({ slots: 16, draws: 2, avgRoundsA: null, avgRoundsB: null }).stall).toBe(false)
  })

  it("零槽位 ⇒ drawRate/roundRatio 全为 null（不得当 0）", () => {
    const v = classifyStall({ slots: 0, draws: 0 })
    expect(v.drawRate).toBeNull()
    expect(v.stall).toBe(false)
    expect(v.detail).toContain("n/a")
  })

  it("maxRounds 缺省 = 引擎缺省 15（13/15=0.867 不触发，13/14=0.929 触发）", () => {
    expect(DEFAULT_MAX_ROUNDS).toBe(15)
    expect(classifyStall({ slots: 10, draws: 1, avgRoundsA: 13, avgRoundsB: 13 }).reasons).toEqual([])
    expect(classifyStall({ slots: 10, draws: 1, avgRoundsA: 14, avgRoundsB: 14 }).reasons).toContain("round-cap")
    expect(classifyStall({ slots: 10, draws: 1, avgRoundsA: 13, avgRoundsB: 13, options: { maxRounds: 14 } }).reasons).toContain("round-cap")
  })
})

// ── ④ 配对读数（协议 v2 记分）─────────────────────────────────────────

describe("协议 v3：配对读数与协议 v2 记分同源", () => {
  it("A 配对胜 = dir1.wins + dir2.losses；0.5 记分与 ΔWR 分开", () => {
    const r = pairingReadingOf({
      a: "A", b: "B", kind: "pool",
      runs: { aVsB: "d1", bVsA: "d2" },
      aVsB: summary({ planId: "A", wins: 10, losses: 4, draws: 2 }),
      bVsA: summary({ planId: "B", wins: 6, losses: 8, draws: 2 }),
    })
    // A 胜 = 10 (dir1) + 8 (dir2 里 B 的 losses) = 18；A 负 = 4 + 6 = 10；平 = 4
    expect(r.aWins).toBe(18)
    expect(r.bWins).toBe(10)
    expect(r.draws).toBe(4)
    expect(r.slots).toBe(32)
    expect(r.decisive).toBe(28)
    expect(r.aWinRate).toBeCloseTo((18 + 2) / 32, 12)
    expect(r.deltaWR).toBeCloseTo((18 - 10) / 28, 12)
    expect(r.drawRate).toBeCloseTo(4 / 32, 12)
    expect(r.complete).toBe(true)
    expect(r.missing).toBe(false)
  })

  it("镜像恒 50%：同树双向 16-16-0 ⇒ winRate=0.5、ΔWR=0", () => {
    const r = pairingReadingOf({
      a: "n1", b: "n2", kind: "pool",
      runs: { aVsB: "d1", bVsA: "d2" },
      aVsB: summary({ wins: 8, losses: 8, draws: 0 }),
      bVsA: summary({ wins: 8, losses: 8, draws: 0 }),
    })
    expect(r.aWinRate).toBe(0.5)
    expect(r.deltaWR).toBe(0)
  })

  it("d7 平局黑洞：全平局 ⇒ ΔWR=null（不是 0%）且 stall 命中", () => {
    const r = pairingReadingOf({
      a: "A", b: "B", kind: "pool",
      runs: { aVsB: "d1", bVsA: "d2" },
      aVsB: summary({ wins: 0, losses: 0, draws: 16, avgRounds: 15 }),
      bVsA: summary({ wins: 0, losses: 0, draws: 16, avgRounds: 15 }),
    })
    expect(r.decisive).toBe(0)
    expect(r.deltaWR).toBeNull()
    expect(r.aWinRateDecisive).toBeNull()
    expect(r.aWinRate).toBe(0.5)
    expect(r.stall.stall).toBe(true)
    expect(r.warnings.some((w) => w.includes("全平局"))).toBe(true)
  })

  it("只有一个方向 ⇒ partial 告警且绝不把缺的方向当 0 胜", () => {
    const r = pairingReadingOf({
      a: "A", b: "B", kind: "pool",
      runs: { aVsB: "d1", bVsA: "d2" },
      aVsB: summary({ wins: 12, losses: 4, draws: 0 }),
      bVsA: null,
    })
    expect(r.aWins).toBe(12)
    expect(r.slots).toBe(16)
    expect(r.directions).toBe(1)
    expect(r.complete).toBe(false)
    expect(r.missing).toBe(false)
    expect(r.warnings.some((w) => w.includes("不把缺的方向当 0 胜"))).toBe(true)
  })

  it("两个方向都缺 ⇒ missing（不进 BT），零值不是读数", () => {
    const r = pairingReadingOf({
      a: "A", b: "B", kind: "pool",
      runs: { aVsB: "d1", bVsA: "d2" },
      aVsB: null,
      bVsA: null,
    })
    expect(r.missing).toBe(true)
    expect(r.slots).toBe(0)
    expect(r.aWinRate).toBeNull()
    expect(r.warnings.some((w) => w.includes("不得当 0 胜"))).toBe(true)
  })

  it("两侧局数不一致 ⇒ 告警", () => {
    const r = pairingReadingOf({
      a: "A", b: "B", kind: "pool",
      runs: { aVsB: "d1", bVsA: "d2" },
      aVsB: summary({ games: 16 }),
      bVsA: summary({ games: 12 }),
    })
    expect(r.warnings.some((w) => w.includes("局数不一致"))).toBe(true)
  })
})

// ── ④b 逐节点聚合 ─────────────────────────────────────────────────────

describe("协议 v3：逐节点聚合（stall 暴露率）", () => {
  it("方向无关：A 是 a 侧与 b 侧的胜场都要算进该节点", () => {
    const r1 = reading({ a: "A", b: "B", aWins: 12, bWins: 4, draws: 0, slots: 16, decisive: 16, aWinRate: 0.75, deltaWR: 0.5, drawRate: 0 })
    const r2 = reading({ a: "C", b: "A", aWins: 3, bWins: 13, draws: 0, slots: 16, decisive: 16, aWinRate: 0.1875, deltaWR: -0.625, drawRate: 0 })
    const [na] = summarizeArenaNodes([node("A", "candidate")], [r1, r2])
    expect(na.wins).toBe(12 + 13)
    expect(na.losses).toBe(4 + 3)
    expect(na.slots).toBe(32)
    expect(na.stallPairings).toBe(0)
  })

  it("stall 配对数与全平局配对数分列", () => {
    const stallReading = reading({ a: "A", b: "B", draws: 16, slots: 16, stall: classifyStall({ slots: 16, draws: 16, avgRoundsA: 15, avgRoundsB: 15 }) })
    const [na] = summarizeArenaNodes([node("A", "candidate")], [stallReading])
    expect(na.stallPairings).toBe(1)
    expect(na.allDrawPairings).toBe(1)
    expect(na.drawShare).toBe(1)
    expect(na.winRate).toBe(0.5)
  })

  it("missing 配对不计入槽位，但计入 pairings", () => {
    const missing = reading({ a: "A", b: "B", missing: true, directions: 0 })
    const [na] = summarizeArenaNodes([node("A", "candidate")], [missing])
    expect(na.pairings).toBe(1)
    expect(na.scoredPairings).toBe(0)
    expect(na.slots).toBe(0)
    expect(na.winRate).toBeNull()
  })
})

// ── ⑤ Bradley-Terry ───────────────────────────────────────────────────

describe("协议 v3：Bradley-Terry 拟合", () => {
  const triplet = [
    { a: "strong", b: "mid", aWins: 18, bWins: 6, draws: 0 },
    { a: "strong", b: "weak", aWins: 22, bWins: 2, draws: 0 },
    { a: "mid", b: "weak", aWins: 16, bWins: 8, draws: 0 },
  ]

  it("MM 拟合恢复已知强弱顺序，且评级单调", () => {
    const bt = fitBradleyTerry(triplet)
    expect(bt.converged).toBe(true)
    expect(bt.fittedIds).toEqual(["mid", "strong", "weak"])
    expect(bt.ratings.strong).toBeGreaterThan(bt.ratings.mid)
    expect(bt.ratings.mid).toBeGreaterThan(bt.ratings.weak)
    expect(bt.anchorId).toBe("mid")
    expect(bt.ratings.mid).toBe(0)
    expect(bt.connected).toBe(true)
  })

  it("SE 有限且对比 SE 与「直接二项式换算」同量级（K=3 三对等局数）", () => {
    const bt = fitBradleyTerry(triplet)
    for (const c of bt.contrasts) {
      expect(c.seLogit).not.toBeNull()
      expect(c.seLogit ?? 0).toBeGreaterThan(0)
    }
    // strong×weak：n = 24 局、θ 差很大 ⇒ δ 法下 sd(ΔWR) = 50·se（百分点系数 50，不是 25）
    const sw = bt.contrasts.find((c) => (c.a === "strong" && c.b === "weak") || (c.a === "weak" && c.b === "strong"))!
    const res = sw.resolvability!
    expect(res.sdWRpp).toBeCloseTo(50 * (sw.seLogit ?? 0), 9)
    expect(res.halfWidth95Pp).toBeCloseTo(1.959963984540054 * res.sdWRpp, 9)
    expect(res.mde80Theta).toBeCloseTo(2.801585218 * (sw.seLogit ?? 0), 9)
    expect(res.mde80Pp).toBeCloseTo((logistic(res.mde80Theta) * 2 - 1) * 100, 9)
  })

  it("null 处 δ 法半宽 = Wilson ΔWR 区间半宽（两个独立口径对账）", () => {
    const bt = fitBradleyTerry([{ a: "a", b: "b", aWins: 52, bWins: 52, draws: 0 }])
    const res = bt.contrasts[0].resolvability!
    const halfWidth = res.halfWidth95Pp
    // Wilson（p̂=0.5, n=104）的 ΔWR 半宽 = (2·half_wilson)·100
    const w = wilsonIntervalOf(52, 104)!
    const wilsonHalfPp = ((w.high - w.low) / 2) * 2 * 100
    expect(halfWidth).toBeCloseTo(wilsonHalfPp, 0)
    expect(Math.abs(halfWidth - wilsonHalfPp)).toBeLessThan(0.5)
  })

  it("功效与 MDE80 在 logit 尺度自洽：15pp 效应在 MDE80 处的功效恰为 80%", () => {
    // 反解：se 使得 MDE80 恰好等于 15pp ⇒ 该 se 下 15pp 的功效 = 0.80
    const se = targetThetaOf(15) / 2.801585218
    const res = resolvabilityOf(se)
    expect(res.power15pp).toBeCloseTo(0.8, 3)
    expect(res.mde80Pp).toBeCloseTo(15, 6)
    // 20pp 目标的同理
    const se20 = targetThetaOf(20) / 2.801585218
    expect(resolvabilityOf(se20).power20pp).toBeCloseTo(0.8, 3)
    expect(resolvabilityOf(se20).mde80Pp).toBeCloseTo(20, 6)
  })

  it("解析式核对：3 节点等局数（n=16/对、无平局）下 se(θi−θj) ≈ √(2/(K·n·w))，w = p q", () => {
    const obs = [
      { a: "x", b: "y", aWins: 8, bWins: 8, draws: 0 },
      { a: "x", b: "z", aWins: 8, bWins: 8, draws: 0 },
      { a: "y", b: "z", aWins: 8, bWins: 8, draws: 0 },
    ]
    const bt = fitBradleyTerry(obs)
    // 全 50% ⇒ w = 0.25，K = 3，n = 16 ⇒ se = √(2/(3·16·0.25)) = √(1/6)
    for (const c of bt.contrasts) {
      expect(c.deltaLogit).toBeCloseTo(0, 9)
      expect(c.seLogit ?? NaN).toBeCloseTo(Math.sqrt(1 / 6), 6)
      expect(c.seLogit ?? NaN).toBeCloseTo(roundRobinContrastSe(3, 8), 9)
    }
  })

  it("平局半胜：全平局仍给 0 差评级（0.5 记分口径），且 drawRate 由调用方单列", () => {
    const bt = fitBradleyTerry([{ a: "a", b: "b", aWins: 0, bWins: 0, draws: 32 }], undefined, { tieMode: "half" })
    expect(bt.ratings.a).toBeCloseTo(0, 9)
    expect(bt.ratings.b).toBeCloseTo(0, 9)
    expect(bt.connected).toBe(true)
  })

  it("decisive 口径：全平局配对整条丢弃 ⇒ 该节点零局数（不给评级，不是 SE=0）", () => {
    const obs = [
      { a: "a", b: "b", aWins: 12, bWins: 4, draws: 0 },
      { a: "b", b: "c", aWins: 0, bWins: 0, draws: 32 },
    ]
    const half = fitBradleyTerry(obs, undefined, { tieMode: "half" })
    expect(half.connected).toBe(true)
    expect(half.fittedIds).toEqual(["a", "b", "c"])
    const dec = fitBradleyTerry(obs, undefined, { tieMode: "decisive" })
    expect(dec.fittedIds).toEqual(["a", "b"])
    expect(dec.unrateableIds).toEqual(["c"])
    expect(dec.ratings.c).toBeUndefined()
    expect(dec.ratingStandardErrors.c).toBeUndefined()
    expect(dec.contrasts.every((c) => c.a !== "c" && c.b !== "c")).toBe(true)
    expect(dec.uninformativePairs.some((p) => p.a === "b" && p.b === "c")).toBe(true)
    expect(dec.warnings.some((w) => w.includes("零局数节点"))).toBe(true)
  })

  it("decisive 口径：图不连通 ⇒ connected=false 且断裂侧 SE=null（不得读作 0）", () => {
    const obs = [
      { a: "a", b: "b", aWins: 12, bWins: 4, draws: 0 },
      { a: "c", b: "d", aWins: 3, bWins: 13, draws: 0 },
    ]
    const bt = fitBradleyTerry(obs, undefined, { tieMode: "decisive" })
    expect(bt.connected).toBe(false)
    expect(bt.anchorId).toBe("a")
    expect(bt.disconnectedIds).toEqual(["c", "d"])
    expect(bt.ratingStandardErrors.c).toBeNull()
    expect(bt.ratingStandardErrors.d).toBeNull()
    expect(bt.ratingStandardErrors.a).not.toBeNull()
    expect(bt.warnings.some((w) => w.includes("不连通"))).toBe(true)
    // 断裂侧的对比整条标 uninformative（SE=null），不编造区间
    const broken = bt.contrasts.filter((c) => c.a === "a" && c.b === "c")
    expect(broken).toHaveLength(1)
    expect(broken[0].uninformative).toBe(true)
    expect(broken[0].seLogit).toBeNull()
    expect(broken[0].ci95).toBeNull()
  })

  it("excludeStall：stall 配对按 0 信息处理并单列理由", () => {
    const obs = [
      { a: "a", b: "b", aWins: 12, bWins: 4, draws: 0, stall: false },
      { a: "b", b: "c", aWins: 5, bWins: 5, draws: 6, stall: true },
    ]
    const bt = fitBradleyTerry(obs, undefined, { excludeStall: true })
    expect(bt.uninformativePairs.some((p) => p.reason.includes("stall 配对已排除"))).toBe(true)
    expect(bt.unrateableIds).toEqual(["c"])
    expect(bt.connected).toBe(true)
  })

  it("零局数节点不给评级（≠ 评级 0）；缺数据配对不进似然", () => {
    const bt = fitBradleyTerry([
      { a: "a", b: "b", aWins: 10, bWins: 6, draws: 0 },
      { a: "b", b: "ghost", aWins: 0, bWins: 0, draws: 0 },
    ])
    expect(bt.unrateableIds).toContain("ghost")
    expect(bt.ratings.ghost).toBeUndefined()
    expect(bt.ratingStandardErrors.ghost).toBeUndefined()
    expect(bt.uninformativePairs.some((p) => p.reason.includes("零局数"))).toBe(true)
    expect(bt.fittedIds).toEqual(["a", "b"])
  })

  it("锚点可选；锚定后 anchor 的评级恒为 0 且其 SE = 0", () => {
    const bt = fitBradleyTerry(triplet, undefined, { anchorId: "strong" })
    expect(bt.anchorId).toBe("strong")
    expect(bt.ratings.strong).toBeCloseTo(0, 12)
    expect(bt.ratingStandardErrors.strong).toBeCloseTo(0, 6)
    expect(bt.ratings.weak).toBeLessThan(0)
  })

  it("确定性：同输入两次拟合逐位相同；迭代次数一致", () => {
    const a = fitBradleyTerry(triplet)
    const b = fitBradleyTerry(triplet)
    expect(JSON.stringify(a.ratings)).toBe(JSON.stringify(b.ratings))
    expect(a.iterations).toBe(b.iterations)
  })

  it("无有效配对 ⇒ 不拟合并给告警（不返回空评级为 0）", () => {
    const bt = fitBradleyTerry([{ a: "a", b: "b", aWins: 0, bWins: 0, draws: 0 }])
    expect(bt.fittedIds).toEqual([])
    expect(bt.anchorId).toBeNull()
    expect(bt.warnings.some((w) => w.includes("无法拟合 BT"))).toBe(true)
  })

  it("缺省旋钮常量与护栏齐备", () => {
    expect(ARENA_BT_DEFAULTS.tieMode).toBe("half")
    expect(ARENA_BT_DEFAULTS.excludeStall).toBe(false)
    expect(ARENA_BT_DEFAULTS.ridge).toBe(0)
    expect(ARENA_GUARDS.length).toBeGreaterThanOrEqual(6)
    expect(ARENA_GUARDS.some((g) => g.includes("summary.side1.json"))).toBe(true)
    expect(ARENA_GUARDS.some((g) => g.includes("参考树必须声明归属臂"))).toBe(true)
  })

  it("ridge > 0 时给偏但有限的评级并告警", () => {
    const bt = fitBradleyTerry([{ a: "a", b: "b", aWins: 0, bWins: 16, draws: 0 }], undefined, { ridge: 1e-6 })
    expect(bt.warnings.some((w) => w.includes("岭正则"))).toBe(true)
    expect(Number.isFinite(bt.ratings.b)).toBe(true)
    expect(bt.ratings.b).toBeGreaterThan(0)
  })
})

// ── ⑥ 分辨力解析式与设计表 ────────────────────────────────────────────

describe("协议 v3：分辨力解析式与设计表", () => {
  it("K=2 时 se(θ) 与二项式直接换算一致：sd(ΔWR) = 0.5/√N（N = 2g）", () => {
    const g = 60
    const se = roundRobinContrastSe(2, g, 0.25)
    expect(se).toBeCloseTo(Math.sqrt(2 / (2 * (2 * g) * 0.25)), 12)
    // 二项式：sd(p) = 0.5/√(2g) ⇒ sd(θ) = sd(p)/σ'(0) = sd(p)/0.25
    expect(se).toBeCloseTo(0.5 / Math.sqrt(2 * g) / 0.25, 12)
    expect(resolvabilityOf(se).sdWRpp).toBeCloseTo((0.5 * se) * 100, 12)
  })

  it("roundRobinContrastSe 的两种读法：固定 g 时 K 越大 se 越小；固定总局数时 K 越大 se 越大", () => {
    // 固定每对每方向 g：K 越大越好（其余配对提供间接信息）
    expect(roundRobinContrastSe(4, 10)).toBeLessThan(roundRobinContrastSe(2, 10))
    expect(roundRobinContrastSe(8, 10)).toBeLessThan(roundRobinContrastSe(4, 10))
    // 固定总局数 N：se = √((K−1)/(N·w))
    const N = 300
    for (const k of [2, 3, 4, 5, 6]) {
      const g = N / (k * (k - 1))
      expect(roundRobinContrastSe(k, g, 0.25)).toBeCloseTo(Math.sqrt((k - 1) / (N * 0.25)), 12)
    }
    const seFixed = (k: number): number => roundRobinContrastSe(k, N / (k * (k - 1)), 0.25)
    expect(seFixed(2)).toBeLessThan(seFixed(4))
    expect(seFixed(4)).toBeLessThan(seFixed(8))
  })

  it("requiredGamesPerDirection：代回解析式恰好命中目标（logit 判据）", () => {
    for (const k of [2, 3, 4, 5]) {
      for (const target of [15, 20]) {
        const w = winVarianceAtTarget(target)
        const gMde = requiredGamesPerDirection(k, target, "mde80", w)
        expect(resolvabilityOf(roundRobinContrastSe(k, gMde, w)).mde80Pp).toBeCloseTo(target, 6)
        const gHalf = requiredGamesPerDirection(k, target, "halfWidth95", w)
        // "95% CI 恰好排除" = 该 se 下目标效应的功效为 50%
        const resHalf = resolvabilityOf(roundRobinContrastSe(k, gHalf, w))
        expect(target === 15 ? resHalf.power15pp : resHalf.power20pp).toBeCloseTo(0.5, 3)
      }
    }
  })

  it("winVarianceAtTarget / targetThetaOf：ΔWR pp → p 用 0.5+pp/200（15pp⇒0.575、20pp⇒0.60）", () => {
    expect(winVarianceAtTarget(15)).toBeCloseTo(0.575 * 0.425, 12)
    expect(winVarianceAtTarget(20)).toBeCloseTo(0.6 * 0.4, 12)
    expect(targetThetaOf(15)).toBeCloseTo(logit(0.575), 12)
    expect(targetThetaOf(20)).toBeCloseTo(logit(0.6), 12)
    expect(() => winVarianceAtTarget(0)).toThrow(/targetPp/)
    expect(() => winVarianceAtTarget(200)).toThrow(/targetPp/)
  })

  it("设计表：K=2、ΔWR 15pp 的 MDE80 需 g=176（352 局）、20pp 需 g=100（200 局）；K 越大总局数越贵", () => {
    const table = roundRobinDesignTable([2, 4, 8], [15, 20])
    const k2t15 = table.find((r) => r.poolSize === 2 && r.targetPp === 15)!
    expect(k2t15.winVariance).toBeCloseTo(0.244375, 12)
    expect(k2t15.targetTheta).toBeCloseTo(logit(0.575), 12)
    expect(k2t15.gamesPerDirectionMde80).toBe(176)
    expect(k2t15.gamesTotalMde80).toBe(352)
    expect(k2t15.gamesPerDirectionHalfWidth95).toBe(87)
    const k2t20 = table.find((r) => r.poolSize === 2 && r.targetPp === 20)!
    expect(k2t20.gamesPerDirectionMde80).toBe(100)
    expect(k2t20.gamesTotalMde80).toBe(200)
    // K=4/K=8：每对局数被摊薄，总局数单调涨
    const k4 = table.find((r) => r.poolSize === 4 && r.targetPp === 15)!
    const k8 = table.find((r) => r.poolSize === 8 && r.targetPp === 15)!
    expect(k4.gamesPerDirectionMde80).toBe(88)
    expect(k4.gamesTotalMde80).toBe(88 * 12)
    expect(k8.gamesPerDirectionMde80).toBe(44)
    expect(k8.gamesTotalMde80).toBe(44 * 56)
    expect(k2t15.gamesTotalMde80).toBeLessThan(k4.gamesTotalMde80)
    expect(k4.gamesTotalMde80).toBeLessThan(k8.gamesTotalMde80)
  })

  it("非法入参抛错（poolSize / games / winVariance / targetPp）", () => {
    expect(() => roundRobinContrastSe(1, 10)).toThrow(/poolSize/)
    expect(() => roundRobinContrastSe(2, 0)).toThrow(/gamesPerPairPerDirection/)
    expect(() => roundRobinContrastSe(2, 10, 0)).toThrow(/winVariance/)
    expect(() => roundRobinContrastSe(2, 10, 0.3)).toThrow(/winVariance/)
    expect(() => requiredGamesPerDirection(2, 0)).toThrow(/targetPp/)
    expect(() => resolvabilityOf(-1)).toThrow(/seLogit/)
    expect(() => normalQuantile(0)).toThrow(/0 < p < 1/)
  })

  it("normalQuantile 对标准值准确（1.96 / 0.84）", () => {
    expect(normalQuantile(0.975)).toBeCloseTo(1.959963984540054, 6)
    expect(normalQuantile(0.8)).toBeCloseTo(0.8416212335729143, 6)
    expect(normalQuantile(0.025)).toBeCloseTo(-1.959963984540054, 6)
  })

  it("wilsonIntervalOf：与 BT 的 SE 对账（镜像 50% 下宽度 ≈ 2·1.96·0.5/√n）", () => {
    const n = 120
    const w = wilsonIntervalOf(60, n)!
    expect(w.phat).toBeCloseTo(0.5, 12)
    expect(w.width).toBeCloseTo(2 * 1.959963984540054 * (0.5 / Math.sqrt(n)), 2)
    // 与 δ 法 BT 的 K=2 对比 SE 对账：宽度 = 2·1.96·0.5·se(θ)（百分点系数 50），两口径差 <2%
    const se = roundRobinContrastSe(2, n / 2, 0.25)
    expect(2 * w.width).toBeCloseTo(2 * 1.959963984540054 * 0.5 * se, 1)
  })

  it("wilsonIntervalOf：边界与非法入参（0 局 ⇒ null；越界 ⇒ 抛错）", () => {
    expect(wilsonIntervalOf(0, 0)).toBeNull()
    expect(wilsonIntervalOf(0, 10)!.low).toBeGreaterThanOrEqual(0)
    expect(wilsonIntervalOf(10, 10)!.high).toBeLessThanOrEqual(1)
    expect(wilsonIntervalOf(5, 10)!.phat).toBeCloseTo(0.5, 12)
    expect(() => wilsonIntervalOf(11, 10)).toThrow(/successes/)
    expect(() => wilsonIntervalOf(-1, 10)).toThrow(/successes/)
  })
})

// ── ⑥b 对比读数的尺度统一（F10，2026-09-19 勘误）────────────────────────

describe("协议 v3：contrastReadingOf 尺度统一（F10）", () => {
  it("deltaWRpp 是文档 ΔWR 口径（全尺度 2σ−1），deltaWinRateAdvantagePp 是旧口径（半尺度）", () => {
    for (const [d, se] of [[0, 0.1], [0.3, 0.12], [-0.47, 0.11], [0.9, 0.2]] as const) {
      const r = contrastReadingOf(d, se)
      expect(r.deltaWRpp).toBeCloseTo((2 * logistic(d) - 1) * 100, 12)
      expect(r.deltaWinRateAdvantagePp).toBeCloseTo((logistic(d) - 0.5) * 100, 12)
      expect(r.deltaWRpp).toBeCloseTo(2 * r.deltaWinRateAdvantagePp, 12)
      expect(r.ci95Method).toBe("logistic")
    }
  })

  it("ci95 端点 = logistic 反变换（不是 δ 法线性近似）", () => {
    const z = 1.959963984540054
    const d = -0.4746225751020301
    const se = 0.10961615911115925
    const r = contrastReadingOf(d, se)
    expect(r.ci95!.lowPp).toBeCloseTo((2 * logistic(d - z * se) - 1) * 100, 12)
    expect(r.ci95!.highPp).toBeCloseTo((2 * logistic(d + z * se) - 1) * 100, 12)
    // 点估计落在区间内
    expect(r.deltaWRpp).toBeGreaterThan(r.ci95!.lowPp)
    expect(r.deltaWRpp).toBeLessThan(r.ci95!.highPp)
  })

  it("δ 法参考列 = deltaWRpp ± resolvabilityOf(se).halfWidth95Pp，且 |Δθ| 大时比 logistic 更宽", () => {
    const d = 0.9
    const se = 0.25
    const r = contrastReadingOf(d, se)
    const hw = resolvabilityOf(se).halfWidth95Pp
    expect(r.ci95DeltaMethodPp!.lowPp).toBeCloseTo(r.deltaWRpp - hw, 12)
    expect(r.ci95DeltaMethodPp!.highPp).toBeCloseTo(r.deltaWRpp + hw, 12)
    const logisticWidth = r.ci95!.highPp - r.ci95!.lowPp
    const deltaWidth = r.ci95DeltaMethodPp!.highPp - r.ci95DeltaMethodPp!.lowPp
    expect(logisticWidth).toBeLessThan(deltaWidth)
  })

  it("Δθ=0 处两口径几乎重合（线性化在工作点有效）", () => {
    const r = contrastReadingOf(0, 0.10684900519789581)
    expect(r.deltaWRpp).toBeCloseTo(0, 12)
    expect(r.ci95!.lowPp).toBeCloseTo(r.ci95DeltaMethodPp!.lowPp, 1)
    expect(r.ci95!.highPp).toBeCloseTo(r.ci95DeltaMethodPp!.highPp, 1)
  })

  it("不可识别（se=null）⇒ 两个区间都 null（不得读作零宽度），点估计仍给出", () => {
    const r = contrastReadingOf(0.4, null)
    expect(r.ci95).toBeNull()
    expect(r.ci95DeltaMethodPp).toBeNull()
    expect(r.deltaWRpp).toBeCloseTo((2 * logistic(0.4) - 1) * 100, 12)
    expect(() => contrastReadingOf(Number.NaN, 0.1)).toThrow(/deltaLogit/)
    expect(() => contrastReadingOf(0.1, -0.2)).toThrow(/seLogit/)
  })

  it("fitBradleyTerry 的对比字段走同一函数（点估计可预测、ci95 自洽）", () => {
    const bt = fitBradleyTerry([
      { a: "strong", b: "weak", aWins: 22, bWins: 2, draws: 0 },
    ], undefined, { anchorId: "strong" })
    const c = bt.contrasts[0]
    expect(c.deltaWRpp).toBeCloseTo((2 * logistic(c.deltaLogit) - 1) * 100, 12)
    expect(c.deltaWinRateAdvantagePp).toBeCloseTo((logistic(c.deltaLogit) - 0.5) * 100, 12)
    expect(c.deltaWRpp).toBeCloseTo(2 * c.deltaWinRateAdvantagePp, 12)
    expect(c.ci95Method).toBe("logistic")
    // ΔWR 点估计（σ 口径）与配对读数的 (W−L)/(W+L) 同值（同一棵树对）
    expect(c.deltaWRpp).toBeCloseTo((22 - 2) / 24 * 100, 9)
    expect(c.ci95!.lowPp).toBeLessThan(c.deltaWRpp)
    expect(c.ci95!.highPp).toBeGreaterThan(c.deltaWRpp)
  })
})

// ── ⑦ 渲染 ────────────────────────────────────────────────────────────

describe("协议 v3：渲染", () => {
  it("逐配对表含 stall 列与 ΔWR 的 n/a", () => {
    const stallReading = reading({
      a: "A", b: "B", draws: 32, slots: 32,
      stall: classifyStall({ slots: 32, draws: 32, avgRoundsA: 15, avgRoundsB: 15 }),
      aWinRate: 0.5,
    })
    const md = renderArenaPairingTable([stallReading])
    expect(md).toContain("| A × B |")
    expect(md).toContain("draw-dominated+round-cap")
    expect(md).toContain("| n/a |")
  })

  it("逐节点表含 stall 配对数与平局占比", () => {
    const [na] = summarizeArenaNodes([node("A", "candidate", { arm: "off" })], [
      reading({ a: "A", b: "B", draws: 16, slots: 16, stall: classifyStall({ slots: 16, draws: 16 }) }),
    ])
    const md = renderArenaNodeTable([na])
    expect(md).toContain("| A | candidate | off |")
    expect(md).toContain("100.0%")
  })

  it("BT 评级表与对比表：不可识别（断裂侧）渲染 n/a 而非 0", () => {
    const bt = fitBradleyTerry([
      { a: "a", b: "b", aWins: 10, bWins: 6, draws: 0 },
      { a: "c", b: "d", aWins: 12, bWins: 4, draws: 0 },
    ], undefined, { anchorId: "a" })
    const ratingMd = renderBtRatingTable(bt)
    expect(ratingMd).toContain("n/a（不可识别）")
    expect(ratingMd).toContain("未识别")
    const contrastMd = renderBtContrastTable(bt)
    expect(contrastMd).toContain("n/a")
    expect(contrastMd).toContain("| 否 |")
  })

  it("对比表标清 ΔWR 尺度与 CI 算法（F10）：含 logistic 列、δ 法参考列与脚注", () => {
    const bt = fitBradleyTerry([
      { a: "strong", b: "weak", aWins: 20, bWins: 4, draws: 0 },
    ])
    const md = renderBtContrastTable(bt)
    expect(md).toContain("ΔWR(A−B)†")
    expect(md).toContain("95% CI(A−B)†（logistic）")
    expect(md).toContain("95% CI（δ 法参考）‡")
    expect(md).toContain("logistic 反变换")
    expect(md).toContain("δ 法参考：")
    // 表内数值与该对比的字段逐值一致
    const c = bt.contrasts[0]
    expect(md).toContain(`| ${c.deltaWRpp.toFixed(1)}pp`)
    expect(md).toContain(`[${c.ci95!.lowPp.toFixed(1)}, ${c.ci95!.highPp.toFixed(1)}]pp`)
    expect(md).toContain(`[${c.ci95DeltaMethodPp!.lowPp.toFixed(1)}, ${c.ci95DeltaMethodPp!.highPp.toFixed(1)}]pp`)
  })

  it("BT 评级表按评级降序，名次连续", () => {
    const bt = fitBradleyTerry([
      { a: "strong", b: "weak", aWins: 20, bWins: 4, draws: 0 },
    ])
    const md = renderBtRatingTable(bt)
    const rows = md.split("\n").filter((l) => l.startsWith("| ") && !l.includes("名次"))
    expect(rows[0]).toContain("| strong |")
    expect(rows[1]).toContain("| weak |")
  })
})
