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
 * rule-ablation 纯函数单测（零引擎、零对局）：
 *
 * 1. 预注册 schema：必填字段、未知键、重复候选、mirror/nn 对手、端点/metric、seatPairs 组合；
 * 2. 身份校验：planId / sha256 / side / 牌表 / 版本 / seedBase / games / 座次逐项拒绝；
 * 3. ruleRef 解析：不存在、多义、opening/script/add/层前缀不支持；
 * 4. 消融计划：remove/revise 的 parent/derived 谱系、computePlanId、实质差异闸；
 * 5. 同 (seed, planSide) 配对（顺序无关、单侧缺失、重复键）；
 * 6. Bonferroni 分母、bootstrap CI / 符号检验、零信息 insufficient；
 * 7. 报告 Markdown 的边界文案（估计不是证明）。
 */

import { describe, expect, it } from "vitest"
import { DEFAULT_ASSETS_MANAGER } from "@gi-tcg/assets-manager"
import type { DeckConfig } from "@gi-tcg/core"
import type { GamePlanV1 } from "./game-plan-v1.js"
import { computePlanId } from "./validate.js"
import { bootstrapPercentileCiOf } from "./plan-gate.js"
import {
  RULE_ABLATION_CAVEATS,
  RULE_ABLATION_PREREG_SCHEMA,
  ablationArmIdentityErrorsOf,
  bootstrapClusterPercentileCiOf,
  buildAblationVariant,
  correctedAlphaOf,
  metricValueOf,
  pairAblationGames,
  parseRuleAblationPrereg,
  renderRuleAblationMarkdown,
  resolveAblationRule,
  summarizeAblationEffect,
  validateRuleAblationIdentity,
  type RuleAblationIdentity,
  type RuleAblationPrereg,
  type RuleAblationReport,
} from "./rule-ablation.js"

const DECK0 = "ASBg2xwOATAw408OBEDw5JAPCRAA9JcPCUBw9aoPClCg9rwPC2HAC8kQDLGQEdIRDTAA"
const DECK1 = "APBw4CAOAABA8Y4PCBDg9JcPCUBw9b0PDFAg9sIPDIGQCskQDKHQC80QDbHQDt8QDeAA"
const deck0 = DEFAULT_ASSETS_MANAGER.decode(DECK0) as DeckConfig

function makePlan(overrides: Partial<GamePlanV1> = {}): GamePlanV1 {
  const plan: GamePlanV1 = {
    version: "GamePlanV1",
    planId: "placeholder",
    parentPlanId: null,
    createdAt: "2026-11-04T00:00:00.000Z",
    author: "manual",
    context: {
      deckCode: DECK0,
      opponent: { kind: "known_deck", deckCode: DECK1 },
      gameVersion: "v4.8.0",
    },
    predictions: {
      winRateEstimate: 0.5,
      expectedRounds: 6,
      confidence: 0.5,
      keyThreats: ["测试威胁"],
    },
    opening: {
      chooseActive: [{ characterDefId: deck0.characters[0]!, reason: "首发" }],
      mulligan: [],
      reroll: [{ keepElements: ["pyro", "omni"], reason: "留火骰" }],
    },
    phases: [],
    rules: [
      {
        priority: 90,
        when: [{ field: "dice.total", op: "<=", value: 2 }],
        then: { action_case: "declareEnd" },
        reason: "骰尽结束回合",
      },
      {
        priority: 80,
        when: [{ field: "dice.total", op: "<=", value: 4 }],
        then: { action_case: "declareEnd" },
        reason: "更早收手",
      },
    ],
    fallback: { policy: "conservative" },
    ...overrides,
  }
  plan.planId = computePlanId(plan)
  return plan
}

function preregOf(base: GamePlanV1): RuleAblationPrereg {
  return {
    schema: RULE_ABLATION_PREREG_SCHEMA,
    experimentId: "unit-test",
    basePlan: { file: "base.json", sha256: "a".repeat(64), planId: base.planId },
    opponent: { type: "plan", file: "opponent.json", sha256: "b".repeat(64), planId: "opponentplan" },
    side: 0,
    planDeckCode: DECK0,
    opponentDeckCode: DECK1,
    gameVersion: "v4.8.0",
    seedBase: 100,
    games: 8,
    alternateFirstPlayer: true,
    seatPairs: true,
    endpoint: { kind: "winRate" },
    alpha: 0.05,
    rules: [
      { id: "r90", ruleRef: "global:90", op: "remove" },
      { id: "r80", ruleRef: "global:80", op: "remove" },
    ],
    stopRule: "8 seeds per arm; no interim peeking",
  }
}

function identityOf(base: GamePlanV1): RuleAblationIdentity {
  return {
    basePlanId: base.planId,
    baseFileSha256: "a".repeat(64),
    opponentKind: "plan",
    opponentPlanId: "opponentplan",
    opponentFileSha256: "b".repeat(64),
    side: 0,
    planDeckCode: DECK0,
    opponentDeckCode: DECK1,
    gameVersion: "v4.8.0",
    seedBase: 100,
    games: 8,
    alternateFirstPlayer: true,
    seatPairs: true,
  }
}

const RAW_PREREG = {
  schema: RULE_ABLATION_PREREG_SCHEMA,
  experimentId: "unit-test",
  basePlan: { file: "base.json", sha256: "a".repeat(64), planId: "plan00000001" },
  opponent: { type: "baseline" },
  side: 0,
  planDeckCode: "deck-a",
  opponentDeckCode: "deck-b",
  gameVersion: "v4.8.0",
  seedBase: 100,
  games: 8,
  alternateFirstPlayer: true,
  seatPairs: true,
  endpoint: { kind: "winRate" },
  alpha: 0.05,
  rules: [
    { id: "r1", ruleRef: "global:1", op: "remove" },
    { id: "r2", ruleRef: "global:2", op: "revise", revise: { when: [], then: { action_case: "declareEnd" } } },
  ],
}

describe("parseRuleAblationPrereg", () => {
  it("合法预注册逐字段解析（端点/候选/停止规则）", () => {
    const parsed = parseRuleAblationPrereg(RAW_PREREG)
    expect(parsed.errors).toEqual([])
    expect(parsed.prereg?.experimentId).toBe("unit-test")
    expect(parsed.prereg?.rules).toHaveLength(2)
    expect(parsed.prereg?.seatPairs).toBe(true)
    expect(parsed.prereg?.stopRule).toBeUndefined()
  })

  it("未知键 / 非法 schema / 空 rules 都拒绝", () => {
    const unknown = parseRuleAblationPrereg({ ...RAW_PREREG, surprise: 1 })
    expect(unknown.prereg).toBeNull()
    expect(unknown.errors.join(" ")).toContain("未知键 surprise")

    const badSchema = parseRuleAblationPrereg({ ...RAW_PREREG, schema: "other/1" })
    expect(badSchema.errors.join(" ")).toContain("schema")

    const empty = parseRuleAblationPrereg({ ...RAW_PREREG, rules: [] })
    expect(empty.errors.join(" ")).toContain("rules")
  })

  it("重复 id / 重复 ruleRef 拒绝（候选集必须可唯一寻址）", () => {
    const duplicateId = parseRuleAblationPrereg({
      ...RAW_PREREG,
      rules: [
        { id: "same", ruleRef: "global:1", op: "remove" },
        { id: "same", ruleRef: "global:2", op: "remove" },
      ],
    })
    expect(duplicateId.errors.join(" ")).toContain("id 重复：same")

    const duplicateRef = parseRuleAblationPrereg({
      ...RAW_PREREG,
      rules: [
        { id: "a", ruleRef: "global:1", op: "remove" },
        { id: "b", ruleRef: "global:1", op: "remove" },
      ],
    })
    expect(duplicateRef.errors.join(" ")).toContain("ruleRef 重复")
  })

  it("mirror / nn 对手拒绝；缺 revise 载荷拒绝；只改 reason 拒绝", () => {
    for (const type of ["mirror", "nn"]) {
      const parsed = parseRuleAblationPrereg({ ...RAW_PREREG, opponent: { type } })
      expect(parsed.prereg).toBeNull()
      expect(parsed.errors.join(" ")).toMatch(/mirror|nn/)
    }
    const noRevise = parseRuleAblationPrereg({
      ...RAW_PREREG,
      rules: [{ id: "r1", ruleRef: "global:1", op: "revise" }],
    })
    expect(noRevise.errors.join(" ")).toContain("必须给 revise 载荷")

    const reasonOnly = parseRuleAblationPrereg({
      ...RAW_PREREG,
      rules: [{ id: "r1", ruleRef: "global:1", op: "revise", revise: { reason: "只改理由" } }],
    })
    expect(reasonOnly.errors.join(" ")).toContain("至少要给 when 或 then")
  })

  it("seatPairs 必须配 alternateFirstPlayer 与偶数 games", () => {
    const noAlternate = parseRuleAblationPrereg({ ...RAW_PREREG, alternateFirstPlayer: false })
    expect(noAlternate.errors.join(" ")).toContain("seatPairs=true 需要 alternateFirstPlayer=true")

    const odd = parseRuleAblationPrereg({ ...RAW_PREREG, games: 7 })
    expect(odd.errors.join(" ")).toContain("games 必须是偶数")
  })

  it("机制端点闭集：ruleHits 可给 ruleRef，其它 metric 不接受 ruleRef", () => {
    const valid = parseRuleAblationPrereg({
      ...RAW_PREREG,
      endpoint: { kind: "mechanism", metric: "ruleHits", ruleRef: "global:1" },
    })
    expect(valid.prereg?.endpoint).toEqual({ kind: "mechanism", metric: "ruleHits", ruleRef: "global:1" })

    const bad = parseRuleAblationPrereg({
      ...RAW_PREREG,
      endpoint: { kind: "mechanism", metric: "coverage", ruleRef: "global:1" },
    })
    expect(bad.errors.join(" ")).toContain("只对 metric=ruleHits 合法")
  })
})

describe("validateRuleAblationIdentity", () => {
  it("身份完全一致 ⇒ 无错误", () => {
    const base = makePlan()
    expect(validateRuleAblationIdentity(preregOf(base), identityOf(base))).toEqual([])
  })

  it("planId / sha256 / side / 牌表 / 版本 / seedBase / games / 座次逐项报错", () => {
    const base = makePlan()
    const prereg = preregOf(base)
    const errors = validateRuleAblationIdentity(prereg, {
      ...identityOf(base),
      basePlanId: "staleplan001",
      baseFileSha256: "c".repeat(64),
      side: 1,
      planDeckCode: "other-deck",
      opponentDeckCode: "other-opp",
      gameVersion: "v4.9.0",
      seedBase: 101,
      games: 4,
      alternateFirstPlayer: false,
      seatPairs: false,
    }).join("\n")
    for (const needle of [
      "basePlan.planId", "basePlan.sha256", "side=", "planDeckCode=", "opponentDeckCode=",
      "gameVersion=", "seedBase=", "games=", "alternateFirstPlayer=", "seatPairs=",
    ]) {
      expect(errors).toContain(needle)
    }
  })

  it("对手 planId / sha256 也必须一致", () => {
    const base = makePlan()
    const errors = validateRuleAblationIdentity(preregOf(base), {
      ...identityOf(base),
      opponentPlanId: "otherplan001",
      opponentFileSha256: "d".repeat(64),
    }).join("\n")
    expect(errors).toContain("opponent.planId=")
    expect(errors).toContain("opponent.sha256=")
  })
})

describe("resolveAblationRule", () => {
  it("global / phase 规则各命中一条", () => {
    const base = makePlan({
      phases: [{
        phaseId: "early",
        when: [{ field: "round", op: "<=", value: 1 }],
        rules: [{ priority: 10, when: [{ field: "dice.total", op: "<=", value: 1 }], then: { action_case: "declareEnd" }, reason: "phase" }],
      }],
    })
    expect(resolveAblationRule(base, "global:90")).toMatchObject({ ok: true, canonicalKey: "global:90" })
    expect(resolveAblationRule(base, "phase:early:10")).toMatchObject({ ok: true, canonicalKey: "phase:early:10" })
  })

  it("不存在 / 多义 / 不支持的形态", () => {
    const base = makePlan()
    expect(resolveAblationRule(base, "global:999")).toMatchObject({ ok: false, code: "missing" })
    expect(resolveAblationRule(base, "phase:nope:1")).toMatchObject({ ok: false, code: "missing" })
    expect(resolveAblationRule(base, "not-a-ref")).toMatchObject({ ok: false, code: "unparseable" })
    expect(resolveAblationRule(base, "opening:0")).toMatchObject({ ok: false, code: "unsupported" })
    expect(resolveAblationRule(base, "add:global:90")).toMatchObject({ ok: false, code: "unsupported" })
    expect(resolveAblationRule(base, "general:global:90")).toMatchObject({ ok: false, code: "unsupported" })

    const ambiguous = makePlan({
      rules: [
        { priority: 9, when: [{ field: "dice.total", op: "<=", value: 1 }], then: { action_case: "declareEnd" }, reason: "a" },
        { priority: 9, when: [{ field: "dice.total", op: "<=", value: 2 }], then: { action_case: "declareEnd" }, reason: "b" },
      ],
    })
    const resolved = resolveAblationRule(ambiguous, "global:9")
    expect(resolved).toMatchObject({ ok: false, code: "ambiguous" })
  })

  it("intent 局部规则按 canonical 键解析", () => {
    const plan = {
      ...makePlan(),
      version: "GamePlanV2",
      intents: [{ id: "setup", rules: [{ priority: 3, when: [], then: { action_case: "declareEnd" }, reason: "intent" }] }],
    } as unknown as GamePlanV1
    const resolved = resolveAblationRule(plan, "intent:setup:global:3")
    expect(resolved).toMatchObject({ ok: true, canonicalKey: "intent:setup:global:3" })
  })
})

describe("buildAblationVariant：remove / revise / 谱系 / 无差异闸", () => {
  const ctx = { planDeckCode: DECK0, opponentDeckCode: DECK1 }

  it("remove：少一条规则、parent=base、derived 省略、planId 内容寻址", () => {
    const base = makePlan()
    const built = buildAblationVariant(base, { id: "r90", ruleRef: "global:90", op: "remove" }, ctx)
    expect(built.ok).toBe(true)
    if (!built.ok) return
    const variant = built.variant
    expect(variant.plan.rules.map((rule) => rule.priority)).toEqual([80])
    expect(variant.planId).not.toBe(base.planId)
    expect(variant.parentPlanId).toBe(base.planId)
    expect(variant.derivedFromPlanId).toBeNull()
    expect(variant.plan.parentPlanId).toBe(base.planId)
    expect(variant.plan.derivedFromPlanId).toBeUndefined()
    expect(computePlanId(variant.plan)).toBe(variant.planId)
    expect(variant.substantiveDiff).toBeGreaterThan(0)
    expect(variant.canonicalKey).toBe("global:90")
  })

  it("base 自带 derivedFromPlanId 时，直接子代清掉该键（不是继承中间树）", () => {
    const base = makePlan()
    base.derivedFromPlanId = "intermediatetree"
    base.planId = computePlanId(base)
    const built = buildAblationVariant(base, { id: "r90", ruleRef: "global:90", op: "remove" }, ctx)
    expect(built.ok).toBe(true)
    if (!built.ok) return
    expect(built.variant.plan.parentPlanId).toBe(base.planId)
    expect(built.variant.plan.derivedFromPlanId).toBeUndefined()
    expect(built.variant.derivedFromPlanId).toBeNull()
    expect(computePlanId(built.variant.plan)).toBe(built.variant.planId)
  })

  it("revise：when/then 变更进入内容寻址，谱系不跟着变", () => {
    const base = makePlan()
    const built = buildAblationVariant(base, {
      id: "r80",
      ruleRef: "global:80",
      op: "revise",
      revise: { when: [{ field: "dice.total", op: "<=", value: 5 }] },
    }, ctx)
    expect(built.ok).toBe(true)
    if (!built.ok) return
    const rule = built.variant.plan.rules.find((entry) => entry.priority === 80)!
    expect(rule.when).toEqual([{ field: "dice.total", op: "<=", value: 5 }])
    expect(built.variant.parentPlanId).toBe(base.planId)
    expect(built.variant.derivedFromPlanId).toBeNull()
    expect(computePlanId(built.variant.plan)).toBe(built.variant.planId)
  })

  it("无实际内容差异（same when/then 或只改 reason）⇒ 跑前拒绝", () => {
    const base = makePlan()
    const same = buildAblationVariant(base, {
      id: "same",
      ruleRef: "global:80",
      op: "revise",
      revise: { when: base.rules[1]!.when },
    }, ctx)
    expect(same.ok).toBe(false)
    if (!same.ok) expect(same.errors.join(" ")).toContain("没有实质内容差异")

    const reasonOnly = buildAblationVariant(base, {
      id: "reason",
      ruleRef: "global:80",
      op: "revise",
      revise: { when: base.rules[1]!.when, reason: "只改理由" },
    }, ctx)
    expect(reasonOnly.ok).toBe(false)
    if (!reasonOnly.ok) expect(reasonOnly.errors.join(" ")).toContain("没有实质内容差异")
  })

  it("不存在的 ruleRef ⇒ 构造失败（不是静默跳过）", () => {
    const base = makePlan()
    const built = buildAblationVariant(base, { id: "missing", ruleRef: "global:999", op: "remove" }, ctx)
    expect(built.ok).toBe(false)
    if (!built.ok) expect(built.errors.join(" ")).toContain("规则不存在")
  })
})

describe("pairAblationGames：同 (seed, planSide) 配对", () => {
  const row = (seed: number, planSide: 0 | 1, winner: 0 | 1 | null = null) => ({
    gameDir: `game-${seed}-${planSide}`,
    seed,
    planSide,
    winner,
    rounds: 6,
    coverage: 0.5,
    ruleMatched: 1,
    fallback: 0,
    total: 1,
  })

  it("顺序无关；两侧同 seed 同座对齐；单侧缺失计入 skipped", () => {
    const base = [row(5, 0), row(5, 1), row(6, 0)]
    const arm = [row(5, 1), row(5, 0), row(6, 0), row(6, 1)]
    const pairing = pairAblationGames(base, arm)
    expect(pairing.pairs.map((pair) => pair.key)).toEqual(["5:0", "5:1", "6:0"])
    expect(pairing.skipped).toBe(1)
  })

  it("重复 (seed, planSide) 不静默取一条", () => {
    const pairing = pairAblationGames([row(5, 0), row(5, 0)], [row(5, 0)])
    expect(pairing.pairs).toEqual([])
    expect(pairing.duplicateKeys).toEqual(["5:0"])
  })

  it("metricValueOf：胜率按实际执舵侧 0/0.5/1 记分", () => {
    expect(metricValueOf(row(1, 0, 0), "winRate")).toBe(1)
    expect(metricValueOf(row(1, 0, 1), "winRate")).toBe(0)
    expect(metricValueOf(row(1, 1, 1), "winRate")).toBe(1)
    expect(metricValueOf(row(1, 1, null), "winRate")).toBe(0.5)
  })
})

describe("统计：Bonferroni 分母 / bootstrap CI / 符号检验 / 零信息", () => {
  it("校正分母 = 预注册规则数（不因候选 not-run 缩小）", () => {
    expect(correctedAlphaOf(0.05, 1)).toBe(0.05)
    expect(correctedAlphaOf(0.05, 2)).toBe(0.025)
    expect(correctedAlphaOf(0.05, 3)).toBeCloseTo(0.0166667, 6)
  })

  it("逐配对差给出均值、CI、符号计数；方向与显著性一致", () => {
    const effect = summarizeAblationEffect([1, 1, 0.5, 1, 1, 1, 0.5, 1], 0.025)
    expect(effect.n).toBe(8)
    expect(effect.meanDiff).toBeGreaterThan(0)
    expect(effect.armBetter).toBe(8)
    expect(effect.baseBetter).toBe(0)
    expect(effect.ci).not.toBeNull()
    expect(effect.significant).toBe(true)
    expect(effect.direction).toBe("arm-higher")
  })

  it("全零差 = 零信息，不给方向", () => {
    const effect = summarizeAblationEffect([0, 0, 0, 0], 0.025)
    expect(effect.ties).toBe(4)
    expect(effect.significant).toBe(false)
    expect(effect.direction).toBe("not-distinguishable")
  })

  it("普通 alternateFirstPlayer：仍按 (seed, planSide) 独立对，不聚簇", () => {
    const effect = summarizeAblationEffect([1, 1, 1, 1], 0.025)
    expect(effect.resamplingUnit).toBe("seed-seat-pair")
    expect(effect.signUnit).toBe("seed-seat-pair")
    expect(effect.n).toBe(4)
    expect(effect.clusters).toBe(4)
    expect(effect.sign.n).toBe(4)
  })

  it("seatPairs：按 seed 聚簇，符号检验单位 = seed（不是逐配对独立）", () => {
    const clusters = [[1, 1], [1, 1], [1, 1], [1, 1], [1, 1], [1, 1], [1, 1], [1, 1]]
    const effect = summarizeAblationEffect(clusters.flat(), 0.025, { clusters })
    expect(effect.n).toBe(16)
    expect(effect.clusters).toBe(8)
    expect(effect.resamplingUnit).toBe("seed-cluster")
    expect(effect.signUnit).toBe("seed")
    expect(effect.sign.n).toBe(8)
    expect(effect.significant).toBe(true)

    const mixed = summarizeAblationEffect([1, 1, 1, 1, -1, -1, -1, -1], 0.025, {
      clusters: [[1, 1], [1, 1], [-1, -1], [-1, -1]],
    })
    expect(mixed.clusters).toBe(4)
    expect(mixed.sign.n).toBe(4)
    expect(mixed.armBetter).toBe(2)
    expect(mixed.baseBetter).toBe(2)
    expect(mixed.significant).toBe(false)
  })

  it("seatPairs：seed 簇 bootstrap 比逐配对 bootstrap 更宽（同 seed 两侧不独立）", () => {
    const clusters = [[3, 1], [3, 1], [-3, -1], [-3, -1]]
    const flat = clusters.flat()
    const pairCi = bootstrapPercentileCiOf(flat, 0.05, { replicates: 2000 })
    const clusterCi = bootstrapClusterPercentileCiOf(clusters, 0.05, { replicates: 2000 })
    expect(pairCi).not.toBeNull()
    expect(clusterCi).not.toBeNull()
    expect(clusterCi!.halfWidth).toBeGreaterThan(pairCi!.halfWidth)
  })

  it("seed 簇 bootstrap 的覆盖 sanity（固定 LCG，真值 0）", () => {
    let state = 20261104 >>> 0
    const rand = () => {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0
      return state / 4294967296
    }
    let covered = 0
    const trials = 80
    for (let trial = 0; trial < trials; trial++) {
      const clusters = Array.from({ length: 30 }, () => {
        const value = rand() < 0.5 ? -1 : 1
        return [value, value]
      })
      const ci = bootstrapClusterPercentileCiOf(clusters, 0.05, { replicates: 300 })
      if (ci !== null && ci.lower <= 0 && ci.upper >= 0) covered++
    }
    expect(covered / trials).toBeGreaterThanOrEqual(0.8)
  })

  it("臂身份核对：planId / seatPairs / opponent 任一不符都报错", () => {
    const expected = { planId: "plan-a", seatPairs: true, opponentKind: "plan" as const, opponentPlanId: "opp-a" }
    expect(ablationArmIdentityErrorsOf(expected, expected)).toEqual([])
    expect(ablationArmIdentityErrorsOf(expected, { ...expected, planId: "plan-b" }).join(" ")).toContain("planId")
    expect(ablationArmIdentityErrorsOf(expected, { ...expected, seatPairs: false }).join(" ")).toContain("seatPairs")
    expect(ablationArmIdentityErrorsOf(expected, { ...expected, opponentKind: "baseline", opponentPlanId: null }).join(" ")).toContain("opponent.kind")
    expect(ablationArmIdentityErrorsOf(expected, { ...expected, opponentPlanId: "opp-b" }).join(" ")).toContain("opponent.planId")
  })

  it("n<2 时 bootstrap 不允许被当成点估计", () => {
    const effect = summarizeAblationEffect([1], 0.025)
    expect(effect.n).toBe(1)
    expect(effect.significant).toBe(false)
    expect(effect.direction).toBe("not-distinguishable")
  })
})

describe("报告 Markdown：先写边界，再写读数", () => {
  it("caveats 含“估计不是证明 / 不能单独用 constraint-miss 或胜率”，且渲染进报告", () => {
    expect(RULE_ABLATION_CAVEATS.join(" ")).toContain("不是规则普遍因果有效")
    expect(RULE_ABLATION_CAVEATS.join(" ")).toContain("constraint-miss")
    const base = makePlan()
    const report: RuleAblationReport = {
      schema: "rule-ablation-report/1",
      generatedAt: "2026-11-04T00:00:00.000Z",
      dryRun: true,
      prereg: {
        file: "prereg.json",
        sha256: "a".repeat(64),
        experimentId: "unit-test",
        endpoint: { kind: "winRate" },
        alpha: 0.05,
        rulesCount: 2,
        side: 0,
        seedBase: 100,
        games: 8,
        alternateFirstPlayer: true,
        seatPairs: true,
        stopRule: null,
      },
      identity: {
        basePlanId: base.planId,
        baseFileSha256: "a".repeat(64),
        opponentKind: "plan",
        opponentPlanId: "opponentplan",
        opponentFileSha256: "b".repeat(64),
        planDeckCode: DECK0,
        opponentDeckCode: DECK1,
        gameVersion: "v4.8.0",
      },
      correction: { method: "bonferroni", denominator: 2, alpha: 0.05, adjustedAlpha: 0.025, ciLevel: 0.975 },
      integrity: { deriveVersion: null, baseDeriveVersion: null, armDeriveVersions: [], allPresent: false, consistent: false },
      caveats: [...RULE_ABLATION_CAVEATS],
      arms: [],
      warnings: [],
    }
    const md = renderRuleAblationMarkdown(report)
    expect(md).toContain("预注册规则消融报告")
    expect(md).toContain("Bonferroni")
    expect(md).toContain("不是规则普遍因果有效的证明")
    expect(md).toContain("dry-run")
  })
})

describe("B10 差异分解：删除一条规则不得放大语义计数", () => {
  const ctx = { planDeckCode: DECK0, opponentDeckCode: DECK1 }

  /** 造 N 条各不相同的规则（每条 when+then+reason 都不同，便于观察下标位移放大） */
  function manyRulesPlan(count: number): GamePlanV1 {
    const rules = Array.from({ length: count }, (_, i) => ({
      priority: (i + 1) * 10,
      when: [{ field: "dice.total" as const, op: "<=" as const, value: i + 1 }],
      then: { action_case: "declareEnd" as const },
      reason: `规则 ${i + 1}`,
    }))
    return makePlan({ rules } as Partial<GamePlanV1>)
  }

  it("remove 中间一条规则：raw 被位移放大，aligned=0，干预仍是 1 条", () => {
    const base = manyRulesPlan(12)
    const built = buildAblationVariant(base, { id: "mid", ruleRef: "global:60", op: "remove" }, ctx)
    expect(built.ok).toBe(true)
    if (!built.ok) return
    const b = built.variant.diffBreakdown
    // 干预本身就是"删 1 条规则"
    expect(b.intervention).toBe("remove global:60")
    expect(b.ruleAddedOrRemoved).toBe(true)
    // 窗口外没有真叶级改动
    expect(b.alignedSubstantiveLeaves).toBe(0)
    // 位移伪差存在，且 raw 口径把它算进去了（旧口径会被放大）
    expect(b.shiftArtifacts).toBeGreaterThan(0)
    expect(b.rawSubstantiveLeaves).toBe(b.shiftArtifacts + b.alignedSubstantiveLeaves)
    expect(b.rawSubstantiveLeaves).toBeGreaterThan(0)
    // 旧字段保持旧口径（历史可比），新口径才是语义读数
    expect(built.variant.substantiveDiff).toBe(b.rawSubstantiveLeaves)
    expect(built.variant.diffBreakdown.alignedSubstantiveLeaves).toBe(0)
  })

  it("放大随规则数增长，而语义计数恒为 1 条规则（回归：不得把伪差当改动数）", () => {
    const small = buildAblationVariant(manyRulesPlan(4), { id: "s", ruleRef: "global:20", op: "remove" }, ctx)
    const large = buildAblationVariant(manyRulesPlan(16), { id: "l", ruleRef: "global:20", op: "remove" }, ctx)
    expect(small.ok && large.ok).toBe(true)
    if (!small.ok || !large.ok) return
    // 同样是"删 1 条规则"，但旧口径的叶数在 16 条规则的树上明显更大
    expect(large.variant.diffBreakdown.rawSubstantiveLeaves).toBeGreaterThan(small.variant.diffBreakdown.rawSubstantiveLeaves)
    // 语义口径：两次都是 0 条窗口外实质叶、都是 1 条规则的增删
    expect(small.variant.diffBreakdown.alignedSubstantiveLeaves).toBe(0)
    expect(large.variant.diffBreakdown.alignedSubstantiveLeaves).toBe(0)
    expect(small.variant.diffBreakdown.ruleAddedOrRemoved).toBe(true)
    expect(large.variant.diffBreakdown.ruleAddedOrRemoved).toBe(true)
  })

  it("revise 一条规则：无位移伪差，实质叶全部落在 aligned", () => {
    const base = manyRulesPlan(8)
    const built = buildAblationVariant(base, {
      id: "rev",
      ruleRef: "global:40",
      op: "revise",
      revise: { when: [{ field: "dice.total", op: "<=", value: 9 }] },
    }, ctx)
    expect(built.ok).toBe(true)
    if (!built.ok) return
    const b = built.variant.diffBreakdown
    expect(b.shiftArtifacts).toBe(0)
    expect(b.alignedSubstantiveLeaves).toBeGreaterThan(0)
    expect(b.ruleAddedOrRemoved).toBe(false)
    expect(b.rawSubstantiveLeaves).toBe(b.alignedSubstantiveLeaves)
    expect(b.intervention).toBe("revise global:40")
  })

  it("报告 Markdown 写的是「干预 / 对齐后实质叶 / 位移伪差 / 旧口径」，不再把叶数当内容差异", () => {
    const base = manyRulesPlan(10)
    const built = buildAblationVariant(base, { id: "m", ruleRef: "global:50", op: "remove" }, ctx)
    expect(built.ok).toBe(true)
    if (!built.ok) return
    const report: RuleAblationReport = {
      schema: "rule-ablation-report/1",
      generatedAt: "2026-11-09T00:00:00.000Z",
      dryRun: true,
      prereg: {
        file: "prereg.json",
        sha256: "c".repeat(64),
        experimentId: "b10-unit",
        endpoint: { kind: "winRate" },
        alpha: 0.05,
        rulesCount: 1,
        side: 0,
        seedBase: 100,
        games: 8,
        alternateFirstPlayer: true,
        seatPairs: true,
        stopRule: null,
      },
      identity: {
        basePlanId: base.planId,
        baseFileSha256: "a".repeat(64),
        opponentKind: "plan",
        opponentPlanId: "opponentplan",
        opponentFileSha256: "b".repeat(64),
        planDeckCode: DECK0,
        opponentDeckCode: DECK1,
        gameVersion: "v4.8.0",
      },
      correction: { method: "bonferroni", denominator: 1, alpha: 0.05, adjustedAlpha: 0.05, ciLevel: 0.95 },
      integrity: { deriveVersion: null, baseDeriveVersion: null, armDeriveVersions: [], allPresent: false, consistent: false },
      caveats: [...RULE_ABLATION_CAVEATS],
      arms: [{
        id: "m",
        ruleRef: "global:50",
        op: "remove",
        claim: null,
        status: "not-run",
        reason: "dry-run",
        variant: {
          planId: built.variant.planId,
          parentPlanId: built.variant.parentPlanId,
          derivedFromPlanId: null,
          diffSummary: built.variant.diffSummary,
          substantiveDiff: built.variant.substantiveDiff,
          diffBreakdown: built.variant.diffBreakdown,
        },
        endpoint: { kind: "winRate", metric: "winRate", unit: "probability", ruleRef: null },
        games: { base: 0, arm: 0, paired: 0, skipped: 0, duplicates: 0 },
        integrity: { deriveVersion: null, comparable: false },
        effect: null,
        decision: { alpha: 0.05, adjustedAlpha: 0.05, ciLevel: null, significant: false, direction: "not-run" },
      }],
      warnings: [],
    }
    const markdown = renderRuleAblationMarkdown(report)
    expect(markdown).toContain("干预：remove global:50（1 条规则；增删规则/时序=true）")
    expect(markdown).toContain("窗口外实质叶 0 条")
    expect(markdown).toContain("位移伪差")
    expect(markdown).toContain("旧口径（按下标递归，含伪差）")
  })
})
