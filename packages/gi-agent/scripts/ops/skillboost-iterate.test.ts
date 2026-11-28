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
 * skillboost-iterate 纯逻辑离线单测：采纳闸（验证接受）/ 配对记分 / 证据目录选择
 * （summary.json 过滤 + 字典序截断）/ 标签与 seed 派生稳定性。
 *
 * 零子进程、零 LLM、零引擎：只测纯函数（hasSummary 判定注入 ⇒ 证据选择零 fs）。
 * 文件顶部 import 即验证被 import 时不执行 CLI main（同 plan-iterate.test.ts 口径）。
 */

import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { fnv1a } from "./tournament-config.js"
import {
  armLabelOf,
  arenaKeyOf,
  arenaSeedOf,
  authorKeyOf,
  authorSeedOf,
  compareQuality,
  decideAdoption,
  decideSelection,
  DEFAULT_SELECT_NOISE_MARGIN,
  issueDensityOf,
  MISSING_QUALITY,
  pairedScoreOf,
  qualitySignalOf,
  reflectCtrlKeyOf,
  reflectCtrlSeedOf,
  reflectSbKeyOf,
  reflectSbSeedOf,
  resolveSkillBoostConfig,
  selectKeyOf,
  selectBatchKeyOf,
  selectReadyEvidenceDirs,
  selectSeedOf,
  staticPenaltyOf,
  unitLabelOf,
  STRATEGIES,
  type BatchSummaryLite,
  type QualitySignal,
  type ScoredCandidate,
  type SelectionCandidate,
} from "./skillboost-iterate.js"

// ── 采纳闸（SkillBoost 验证接受：score > 0.5 严格才采纳 argmax 候选）────────

describe("decideAdoption", () => {
  const cand = (strategy: string, score: number | null, noOp = false): ScoredCandidate => ({ strategy, score, noOp })

  it("唯一候选 > 0.5 ⇒ 采纳该候选", () => {
    expect(decideAdoption([cand("conservative", 0.625)])).toEqual({ kind: "candidate", strategy: "conservative", score: 0.625 })
  })

  it("多候选 ⇒ 采纳 argmax（且必须 > 0.5）", () => {
    const decision = decideAdoption([cand("conservative", 0.55), cand("balanced", 0.72), cand("prior-extended", 0.6)])
    expect(decision).toEqual({ kind: "candidate", strategy: "balanced", score: 0.72 })
  })

  it("并列 argmax ⇒ 取列表先者（确定性，= STRATEGIES 序）", () => {
    const decision = decideAdoption([cand("conservative", 0.7), cand("balanced", 0.7), cand("prior-extended", 0.4)])
    expect(decision).toEqual({ kind: "candidate", strategy: "conservative", score: 0.7 })
    // 换序 ⇒ 结果随序变化（调用方恒按 STRATEGIES 序传入 ⇒ 跨进程确定）
    expect(decideAdoption([cand("balanced", 0.7), cand("conservative", 0.7)])).toEqual({ kind: "candidate", strategy: "balanced", score: 0.7 })
  })

  it("全部 ≤ 0.5 ⇒ 保留亲本（0.5 本身不过闸：严格 >）", () => {
    expect(decideAdoption([cand("conservative", 0.5), cand("balanced", 0.3), cand("prior-extended", 0.5)])).toEqual({ kind: "parent" })
    expect(decideAdoption([cand("conservative", 0)])).toEqual({ kind: "parent" })
  })

  it("no-op 候选（planId === 亲本）记 0.5 且不跑批 ⇒ 永不通过闸", () => {
    const decision = decideAdoption([cand("conservative", 0.5, true), cand("balanced", 0.4)])
    expect(decision).toEqual({ kind: "parent" })
  })

  it("null 记分（候选缺失/批失败）不参与 argmax；全 null ⇒ 亲本", () => {
    expect(decideAdoption([cand("conservative", null), cand("balanced", 0.6), cand("prior-extended", null)]))
      .toEqual({ kind: "candidate", strategy: "balanced", score: 0.6 })
    expect(decideAdoption([cand("conservative", null), cand("balanced", null)])).toEqual({ kind: "parent" })
    expect(decideAdoption([])).toEqual({ kind: "parent" })
  })

  it("null 与 no-op 混合：no-op 的 0.5 不压住真实候选的 0.6，也不救场 0.5 以下的局面", () => {
    expect(decideAdoption([cand("conservative", 0.5, true), cand("balanced", 0.6)]))
      .toEqual({ kind: "candidate", strategy: "balanced", score: 0.6 })
    expect(decideAdoption([cand("conservative", 0.5, true), cand("balanced", null)])).toEqual({ kind: "parent" })
  })
})

// ── 配对记分（cand-side0 + parent-side0 两方向合并）────────────────────────

describe("pairedScoreOf", () => {
  it("顶层 wins/draws/games 直读：candWins = cand侧 wins + parent侧 losses", () => {
    // cand-side0：8 局 5 胜 2 负 1 平；parent-side0：8 局亲本 3 胜 4 负 1 平（候选反向 4 胜）
    const score = pairedScoreOf(
      { wins: 5, losses: 2, draws: 1, games: 8 },
      { wins: 3, losses: 4, draws: 1, games: 8 },
    )
    expect(score).toEqual({ score: (9 + 0.5 * 2) / 16, wins: 9, draws: 2, games: 16 })
  })

  it("顶层字段缺失 ⇒ 从 perGame 推导（winner === planSide = 胜；null = 平）", () => {
    const perGameOf = (results: Array<0 | 1 | null>, planSide: 0 | 1): BatchSummaryLite["perGame"] =>
      results.map((winner) => ({ planSide, winner }))
    const score = pairedScoreOf(
      { perGame: perGameOf([0, 0, 1, null], 0) }, // 侧 0：2 胜 1 负 1 平
      { perGame: perGameOf([0, 0, null, 1], 1) }, // 侧 1：1 胜 2 负 1 平
    )
    // candWins = 2 + 亲本 losses 2 = 4；draws = 2；games = 8
    expect(score).toEqual({ score: (4 + 0.5 * 2) / 8, wins: 4, draws: 2, games: 8 })
  })

  it("总局数 < 1 ⇒ null（不可记分，调用方按失败处理）", () => {
    expect(pairedScoreOf({}, {})).toBeNull()
    expect(pairedScoreOf({ games: 0 }, { games: 0 })).toBeNull()
  })

  it("全平 ⇒ score = 0.5（不过闸）；全胜 ⇒ 1.0", () => {
    expect(pairedScoreOf({ wins: 0, draws: 8, games: 8 }, { wins: 0, draws: 8, games: 8 })!.score).toBe(0.5)
    expect(pairedScoreOf({ wins: 8, draws: 0, games: 8 }, { wins: 0, losses: 8, draws: 0, games: 8 })!.score).toBe(1)
  })
})

// ── 证据目录选择（summary.json 过滤 + 字典序截断；hasSummary 注入）──────────

describe("selectReadyEvidenceDirs", () => {
  const names = [
    "ds-d0.vs.sb-qm-d1", "ds-d0.vs.ctrl-glm-d7", "ds-d0.vs.ds-d1",
    "ds-d0x.vs.ds-d1", "ds-d0.vs.", "configs", "qm-d0.vs.ds-d0",
  ]
  const allReady = (): boolean => true

  it("只取 <label>.vs.<非空>，前缀不误吞（ds-d0x 不算 ds-d0），字典序", () => {
    const got = selectReadyEvidenceDirs({ runsRoot: "/a/g0/runs", names, label: "ds-d0", hasSummary: allReady, maxDirs: 99 })
    expect(got.kept).toEqual([
      "/a/g0/runs/ds-d0.vs.ctrl-glm-d7",
      "/a/g0/runs/ds-d0.vs.ds-d1",
      "/a/g0/runs/ds-d0.vs.sb-qm-d1",
    ])
    expect(got.dropped).toEqual([])
  })

  it("只保留含 summary.json 的目录（hasSummary 判定先行于截断）", () => {
    const got = selectReadyEvidenceDirs({
      runsRoot: "/a/g0/runs",
      names,
      label: "ds-d0",
      hasSummary: (p) => !p.endsWith("ctrl-glm-d7"), // 第一个字典序目录缺 summary
      maxDirs: 2,
    })
    expect(got.kept).toEqual(["/a/g0/runs/ds-d0.vs.ds-d1", "/a/g0/runs/ds-d0.vs.sb-qm-d1"])
    expect(got.dropped).toEqual([])
  })

  it("截断：字典序保留前 N、丢弃尾部；反斜杠根路径规范成正斜杠", () => {
    const got = selectReadyEvidenceDirs({ runsRoot: "D:\\out\\arena\\g0\\runs\\", names, label: "ds-d0", hasSummary: allReady, maxDirs: 2 })
    expect(got.kept).toEqual(["D:/out/arena/g0/runs/ds-d0.vs.ctrl-glm-d7", "D:/out/arena/g0/runs/ds-d0.vs.ds-d1"])
    expect(got.dropped).toEqual(["D:/out/arena/g0/runs/ds-d0.vs.sb-qm-d1"])
  })

  it("上限非法（< 1）不截断（防御口径）；无匹配 ⇒ 空", () => {
    const got = selectReadyEvidenceDirs({ runsRoot: "/r", names: ["b.vs.a", "a.vs.b"], label: "a", hasSummary: allReady, maxDirs: 0 })
    expect(got.kept).toEqual(["/r/a.vs.b"])
    expect(selectReadyEvidenceDirs({ runsRoot: "/r", names, label: "nobody", hasSummary: allReady, maxDirs: 3 }).kept).toEqual([])
  })

  it("preferred 优先入列（按给定顺序），其余字典序补齐，截断后 dropped 仍有序", () => {
    const got = selectReadyEvidenceDirs({
      runsRoot: "/r",
      names,
      label: "ds-d0",
      hasSummary: allReady,
      maxDirs: 2,
      preferred: ["ds-d0.vs.sb-qm-d1", "ds-d0.vs.nonexistent"],
    })
    expect(got.kept).toEqual(["/r/ds-d0.vs.sb-qm-d1", "/r/ds-d0.vs.ctrl-glm-d7"])
    expect(got.dropped).toEqual(["/r/ds-d0.vs.ds-d1"])
  })

  it("preferred 中无 summary 的目录不占位（回退字典序补齐）", () => {
    const got = selectReadyEvidenceDirs({
      runsRoot: "/r",
      names,
      label: "ds-d0",
      hasSummary: (p) => !p.endsWith("sb-qm-d1"),
      maxDirs: 2,
      preferred: ["ds-d0.vs.sb-qm-d1"],
    })
    expect(got.kept).toEqual(["/r/ds-d0.vs.ctrl-glm-d7", "/r/ds-d0.vs.ds-d1"])
    expect(got.dropped).toEqual([])
  })
})

// ── 标签 / done 键 / seed 派生稳定性 ──────────────────────────────────────

describe("标签与 done 键", () => {
  it("r0 标签 = <model>-<deck>；代际标签 = <arm>-<model>-<deck>（路径安全）", () => {
    expect(unitLabelOf("ds", "d0")).toBe("ds-d0")
    expect(armLabelOf("ctrl", "glm", "d7")).toBe("ctrl-glm-d7")
    expect(armLabelOf("sb", "glm", "d7")).toBe("sb-glm-d7")
    for (const l of [unitLabelOf("ds", "d0"), armLabelOf("ctrl", "glm", "d7"), armLabelOf("sb", "qm", "d1")]) {
      expect(l).toMatch(/^[A-Za-z0-9._-]+$/)
    }
  })

  it("策略集逐字钉住（文件名 = strategyNotesDir/<strategy>.md）", () => {
    expect([...STRATEGIES]).toEqual(["conservative", "balanced", "prior-extended"])
  })

  it("done 键形态钉住（幂等续跑兼容）", () => {
    expect(authorKeyOf("ds", "d0")).toBe("author|ds|d0")
    expect(arenaKeyOf("g0")).toBe("arena|g0")
    expect(reflectCtrlKeyOf("ds", "d0", 1)).toBe("reflect|ctrl|ds|d0|1")
    expect(reflectSbKeyOf("conservative", "ds", "d0", 1)).toBe("reflect|sb|conservative|ds|d0|1")
    expect(selectKeyOf("ds", "d0", 1)).toBe("select|ds|d0|1")
    expect(selectBatchKeyOf("ds", "d0", 1, "balanced", "cand-side0")).toBe("selbatch|ds|d0|1|balanced|cand-side0")
  })
})

describe("seed 派生", () => {
  it("同族派生（seedBase + fnv1a(parts) % 100000），逐字钉住坐标", () => {
    const base = 99600010
    expect(authorSeedOf(base, "ds", "d0")).toBe(base + (fnv1a("author|ds|d0") % 100_000))
    expect(arenaSeedOf(base, "g0")).toBe(base + (fnv1a("arena|g0") % 100_000))
    expect(reflectCtrlSeedOf(base, "ds", "d0", 2)).toBe(base + (fnv1a("reflect|ctrl|ds|d0|2") % 100_000))
    expect(reflectSbSeedOf(base, "balanced", "qm", "d1", 3)).toBe(base + (fnv1a("reflect|sb|balanced|qm|d1|3") % 100_000))
    expect(selectSeedOf(base, "glm", "d7", 1, "prior-extended")).toBe(base + (fnv1a("sel|glm|d7|1|prior-extended") % 100_000))
  })

  it("确定性 + 落在 [seedBase, seedBase+100000)", () => {
    const base = 42071001
    const seeds = [
      authorSeedOf(base, "ds", "d0"), arenaSeedOf(base, "g1"),
      reflectCtrlSeedOf(base, "ds", "d0", 1), reflectSbSeedOf(base, "conservative", "ds", "d0", 1),
      selectSeedOf(base, "ds", "d0", 1, "conservative"),
    ]
    for (const s of seeds) {
      expect(s).toBeGreaterThanOrEqual(base)
      expect(s).toBeLessThan(base + 100_000)
    }
    expect(authorSeedOf(base, "ds", "d0")).toBe(authorSeedOf(base, "ds", "d0"))
  })

  it("跨用途/跨坐标互不相同（读数不共享对局）", () => {
    const base = 1000
    const seeds = new Set([
      authorSeedOf(base, "ds", "d0"),
      reflectCtrlSeedOf(base, "ds", "d0", 1),
      reflectSbSeedOf(base, "conservative", "ds", "d0", 1),
      reflectSbSeedOf(base, "balanced", "ds", "d0", 1),
      reflectSbSeedOf(base, "prior-extended", "ds", "d0", 1),
      selectSeedOf(base, "ds", "d0", 1, "conservative"),
      arenaSeedOf(base, "g0"),
      arenaSeedOf(base, "g1"),
    ])
    expect(seeds.size).toBe(8)
  })
})

// ── GATE-V2 质量信号（主键 issue 密度 / 次键静态罚分；缺失 ≠ 0）──────────────

/** 只填决胜用得上的两腿，其余落档明细留 null（形状与 qualitySignalOf 返回值一致） */
const qsig = (issueDensity: number | null, staticPenalty: number | null = null): QualitySignal => ({
  issueDensity,
  staticPenalty,
  issues: null,
  turns: null,
  duplicateThen: null,
  emptyWhen: null,
  ruleCount: null,
})

describe("issueDensityOf（主键：Σ issueHistogram / turns）", () => {
  it("求和后除以 turns；密度越低越好", () => {
    expect(issueDensityOf({ turns: 4, issueHistogram: { lint: 13, cardFace: 3, patchRejected: 0 } }))
      .toEqual({ issues: 16, turns: 4, density: 4 })
    expect(issueDensityOf({ turns: 2, issueHistogram: { lint: 1 } })!.density).toBe(0.5)
  })

  it("无旁档 / turns 非正 / 直方图非对象 ⇒ null（缺失，绝不按 0 = 最优处理）", () => {
    expect(issueDensityOf(undefined)).toBeNull()
    expect(issueDensityOf(null)).toBeNull()
    expect(issueDensityOf({})).toBeNull()
    expect(issueDensityOf({ turns: 4 })).toBeNull()
    expect(issueDensityOf({ turns: 0, issueHistogram: { lint: 0 } })).toBeNull()
    expect(issueDensityOf({ turns: 3.5, issueHistogram: { lint: 1 } })).toBeNull()
    expect(issueDensityOf({ turns: 4, issueHistogram: [] })).toBeNull()
    expect(issueDensityOf({ turns: 4, issueHistogram: "13" })).toBeNull()
  })

  it("空直方图 = 0 issue（真实读数，非缺失）", () => {
    expect(issueDensityOf({ turns: 4, issueHistogram: {} })).toEqual({ issues: 0, turns: 4, density: 0 })
  })
})

describe("staticPenaltyOf（次键：逐字重复 then + 空 when，含 phase 内规则）", () => {
  const tree = {
    rules: [
      { when: [{ field: "round", op: ">=", value: 1 }], then: { action_case: "useSkill" } },
      { when: [{ field: "round", op: ">=", value: 1 }], then: { action_case: "useSkill" } }, // 逐字重复 then
      { when: [], then: { action_case: "declareEnd" } }, // 空 when（恒真闸）
      { then: { action_case: "playCard" } }, // when 缺失 = 恒真闸
    ],
    phases: [{ phaseId: "early_game", rules: [{ when: [{ field: "round", op: "<=", value: 2 }], then: { action_case: "playCard" } }] }],
  }

  it("规则数含 phase 内规则；重复 then 与空 when 各自计数并相加", () => {
    expect(staticPenaltyOf(tree)).toEqual({ ruleCount: 5, duplicateThen: 2, emptyWhen: 2, penalty: 4 })
  })

  it("干净树 ⇒ 罚分 0；树不可读 ⇒ null（缺失）", () => {
    expect(staticPenaltyOf({ rules: [{ when: [{ field: "round", op: ">=", value: 1 }], then: { action_case: "useSkill" } }] }))
      .toEqual({ ruleCount: 1, duplicateThen: 0, emptyWhen: 0, penalty: 0 })
    expect(staticPenaltyOf(undefined)).toBeNull()
    expect(staticPenaltyOf({})).toBeNull()
    expect(staticPenaltyOf({ rules: [] })).toEqual({ ruleCount: 0, duplicateThen: 0, emptyWhen: 0, penalty: 0 })
  })
})

describe("qualitySignalOf / compareQuality", () => {
  it("合并两腿并保留落档明细；两腿都缺 ⇒ 全 null", () => {
    const when = [{ field: "round", op: ">=", value: 1 }]
    const s = qualitySignalOf({ harness: { turns: 4, issueHistogram: { lint: 5 } }, tree: { rules: [{ when, then: { a: 1 } }, { when, then: { a: 1 } }] } })
    expect(s).toEqual({ issueDensity: 1.25, staticPenalty: 1, issues: 5, turns: 4, duplicateThen: 1, emptyWhen: 0, ruleCount: 2 })
    // 无 when 也进静态罚分（恒真闸）：同一棵树两处各计一次
    expect(qualitySignalOf({ tree: { rules: [{ then: { a: 1 } }, { then: { a: 1 } }] } }).staticPenalty).toBe(3)
    expect(qualitySignalOf({})).toEqual(MISSING_QUALITY)
  })

  it("主键优先：issue 密度低者胜（静态罚分不参与）", () => {
    expect(compareQuality(qsig(1, 9), qsig(2, 0))).toBe(-1)
    expect(compareQuality(qsig(2, 0), qsig(1, 9))).toBe(1)
  })

  it("主键并列 ⇒ 次键（静态罚分）决胜；两腿皆并列 ⇒ 0", () => {
    expect(compareQuality(qsig(1, 3), qsig(1, 5))).toBe(-1)
    expect(compareQuality(qsig(1, 5), qsig(1, 3))).toBe(1)
    expect(compareQuality(qsig(1, 3), qsig(1, 3))).toBe(0)
    expect(compareQuality(MISSING_QUALITY, MISSING_QUALITY)).toBe(0)
  })

  it("单腿缺失 = 该腿最差（缺失不按 0 = 最优）：有 harness 旁档者胜出", () => {
    expect(compareQuality(qsig(9, 9), qsig(null, null))).toBe(-1)
    expect(compareQuality(qsig(null, null), qsig(9, 9))).toBe(1)
    // 主键都缺 ⇒ 落到次键比较
    expect(compareQuality(qsig(null, 1), qsig(null, 2))).toBe(-1)
    // 主键一方有 ⇒ 该腿已决出，次键不翻盘
    expect(compareQuality(qsig(5, 99), qsig(null, 0))).toBe(-1)
  })
})

// ── GATE-V2 采纳闸（噪声区 + 质量决胜；qualityTieBreak=false = 旧行为）──────

describe("decideSelection", () => {
  const cand = (strategy: string, score: number | null, quality?: QualitySignal, noOp = false): SelectionCandidate =>
    quality === undefined ? { strategy, score, noOp } : { strategy, score, noOp, quality }

  it("领先超噪声区（>0.0625）⇒ 按分数，不看质量", () => {
    // 0.6875 - 0.5625 = 0.125 > 1/16；balanced 质量更好也不翻盘
    const decision = decideSelection([
      cand("conservative", 0.6875, qsig(9)),
      cand("balanced", 0.5625, qsig(1)),
    ])
    expect(decision).toEqual({ kind: "candidate", strategy: "conservative", score: 0.6875, tieBrokenBy: "score", contenders: ["conservative"] })
  })

  it("领先恰在噪声区内（= 1 局/16）⇒ 走质量决胜", () => {
    // 0.625 - 0.5625 = 0.0625 = 默认边际上限
    const decision = decideSelection([
      cand("conservative", 0.625, qsig(9)),
      cand("balanced", 0.5625, qsig(1)),
    ])
    expect(decision).toEqual({ kind: "candidate", strategy: "balanced", score: 0.5625, tieBrokenBy: "quality", contenders: ["conservative", "balanced"] })
  })

  it("分数并列 ⇒ 不再按数组序，改按质量（conservative 不再系统性赢）", () => {
    const decision = decideSelection([
      cand("conservative", 0.5625, qsig(4)),
      cand("balanced", 0.5625, qsig(3)),
      cand("prior-extended", 0.5625, qsig(5)),
    ])
    expect(decision).toEqual({ kind: "candidate", strategy: "balanced", score: 0.5625, tieBrokenBy: "quality", contenders: ["conservative", "balanced", "prior-extended"] })
  })

  it("主键并列 ⇒ 次键（静态罚分）决胜", () => {
    const withStatic = decideSelection([
      cand("conservative", 0.5625, { ...qsig(2), staticPenalty: 5 }),
      cand("balanced", 0.5625, { ...qsig(2), staticPenalty: 1 }),
    ])
    expect(withStatic).toEqual({ kind: "candidate", strategy: "balanced", score: 0.5625, tieBrokenBy: "quality", contenders: ["conservative", "balanced"] })
  })

  it("质量全缺失（无 harness 旁档）⇒ 降级为数组序，显式记 order", () => {
    expect(decideSelection([cand("conservative", 0.5625), cand("balanced", 0.5625)]))
      .toEqual({ kind: "candidate", strategy: "conservative", score: 0.5625, tieBrokenBy: "order", contenders: ["conservative", "balanced"] })
    // 一方有旁档、一方缺 ⇒ 有旁档者胜（缺失 = 该腿最差，绝不白拿第一）
    expect(decideSelection([cand("conservative", 0.5625), cand("balanced", 0.5625, qsig(99))]).strategy).toBe("balanced")
    expect(decideSelection([cand("conservative", 0.5625, qsig(99)), cand("balanced", 0.5625)]).strategy).toBe("conservative")
  })

  it("质量最优并列 ⇒ 质量最优组内按数组序（不是简单回落到 contenders[0]）", () => {
    const decision = decideSelection([
      cand("conservative", 0.5625, qsig(9)),
      cand("balanced", 0.5625, qsig(3)),
      cand("prior-extended", 0.5625, qsig(3)),
    ])
    expect(decision).toEqual({ kind: "candidate", strategy: "balanced", score: 0.5625, tieBrokenBy: "order", contenders: ["conservative", "balanced", "prior-extended"] })
  })

  it("qualityTieBreak=false ⇒ 恢复旧行为（边际归零：噪声区内不再决胜，精确并列按数组序）", () => {
    const opts = { qualityTieBreak: false }
    // 噪声区内分数更高者直接赢（不看质量）
    expect(decideSelection([
      cand("conservative", 0.625, qsig(9)),
      cand("balanced", 0.5625, qsig(1)),
    ], opts)).toEqual({ kind: "candidate", strategy: "conservative", score: 0.625, tieBrokenBy: "score", contenders: ["conservative"] })
    // 精确并列 ⇒ 数组序
    expect(decideSelection([
      cand("conservative", 0.5625, qsig(9)),
      cand("balanced", 0.5625, qsig(1)),
    ], opts)).toEqual({ kind: "candidate", strategy: "conservative", score: 0.5625, tieBrokenBy: "order", contenders: ["conservative", "balanced"] })
    expect(decideSelection([cand("balanced", 0.5625), cand("conservative", 0.5625)], opts).strategy).toBe("balanced")
  })

  it("显式边际：0 ⇒ 等价旧闸；放宽到 0.25 ⇒ 把落后 2 局的候选也纳入决胜", () => {
    const pair = [cand("conservative", 0.6875, qsig(9)), cand("balanced", 0.5625, qsig(1))]
    expect(decideSelection(pair, { noiseMargin: 0 })).toEqual({ kind: "candidate", strategy: "conservative", score: 0.6875, tieBrokenBy: "score", contenders: ["conservative"] })
    expect(decideSelection(pair, { noiseMargin: 0.25 })).toEqual({ kind: "candidate", strategy: "balanced", score: 0.5625, tieBrokenBy: "quality", contenders: ["conservative", "balanced"] })
  })

  it("采纳/保留判定与旧闸逐例一致：过闸候选只在 score > 0.5（严格）里取", () => {
    // 最大分 = 0.5（不过闸）⇒ 保留亲本（no-op 0.5 同理）
    expect(decideSelection([cand("conservative", 0.5, qsig(0)), cand("balanced", 0.5)])).toEqual({ kind: "parent", tieBrokenBy: "score", contenders: [] })
    expect(decideSelection([cand("conservative", 0.5, qsig(0), true), cand("balanced", 0.4)])).toEqual({ kind: "parent", tieBrokenBy: "score", contenders: [] })
    expect(decideSelection([])).toEqual({ kind: "parent", tieBrokenBy: "score", contenders: [] })
    // 0.5 的次席不进噪声区（自身没过闸）：conservative 0.5625 直接胜出
    expect(decideSelection([cand("conservative", 0.5625, qsig(9)), cand("balanced", 0.5, qsig(1))]).tieBrokenBy).toBe("score")
    // null 记分不参与
    expect(decideSelection([cand("conservative", null), cand("balanced", 0.5625, qsig(1)), cand("prior-extended", null)]).strategy).toBe("balanced")
  })

  it("默认边际 = 1/16（逐字钉住）", () => {
    expect(DEFAULT_SELECT_NOISE_MARGIN).toBe(0.0625)
  })
})

// ── config：GATE-V2 旋钮（缺省向后兼容 + 非法值 fail-fast）──────────────────

describe("resolveSkillBoostConfig 的 GATE-V2 旋钮", () => {
  const notesDir = mkdtempSync(join(tmpdir(), "sb-gate-v2-"))
  for (const s of STRATEGIES) writeFileSync(join(notesDir, s + ".md"), "note", "utf-8")
  const base = {
    models: [
      { name: "ds", baseUrl: "https://a.example", model: "m", apiKeyEnv: "A_KEY" },
      { name: "qm", baseUrl: "https://b.example", model: "m", apiKeyEnv: "B_KEY" },
    ],
    gameVersion: "v4.8.0",
    decks: [{ label: "d0", code: "x" }, { label: "d1", code: "y" }],
    rounds: 1,
    seedBase: 0,
    arenaGames: 2,
    selectGames: 2,
    evidenceDirsPerTree: 1,
    reflectConcurrency: 1,
    battleConcurrency: 1,
    strategyNotesDir: notesDir,
  }

  it("缺省（旧 config.json）⇒ selectNoiseMargin=1/16、qualityTieBreak=true", () => {
    const cfg = resolveSkillBoostConfig(base, "/")
    expect(cfg.selectNoiseMargin).toBe(DEFAULT_SELECT_NOISE_MARGIN)
    expect(cfg.qualityTieBreak).toBe(true)
    expect(cfg.selectNoiseMargin).toBeCloseTo(0.0625, 12)
  })

  it("显式值透传（含 0 边际 = 旧闸、false = 恢复旧序）", () => {
    const cfg = resolveSkillBoostConfig({ ...base, selectNoiseMargin: 0, qualityTieBreak: false }, "/")
    expect(cfg.selectNoiseMargin).toBe(0)
    expect(cfg.qualityTieBreak).toBe(false)
  })

  it("非法值 fail-fast（越界/非数/非布尔）", () => {
    expect(() => resolveSkillBoostConfig({ ...base, selectNoiseMargin: -0.1 }, "/")).toThrow(/selectNoiseMargin/)
    expect(() => resolveSkillBoostConfig({ ...base, selectNoiseMargin: 0.75 }, "/")).toThrow(/selectNoiseMargin/)
    expect(() => resolveSkillBoostConfig({ ...base, selectNoiseMargin: "0.0625" }, "/")).toThrow(/selectNoiseMargin/)
    expect(() => resolveSkillBoostConfig({ ...base, selectNoiseMargin: Number.NaN }, "/")).toThrow(/selectNoiseMargin/)
    expect(() => resolveSkillBoostConfig({ ...base, qualityTieBreak: "true" }, "/")).toThrow(/qualityTieBreak/)
  })
})
