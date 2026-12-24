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
 * normalizePlanNumericFields / validateGamePlan 的 target 归一化测试：
 * LLM 把数字 id 写成字符串（"1605"）时，target 若未归一化会在运行时
 * （matchTarget 的 typeof number 检查）变成永不命中的死规则。
 */

import { describe, expect, it } from "vitest"
import { CURRENT_VERSION } from "@gi-tcg/core"
import type { GameData } from "@gi-tcg/core"
import getData from "@gi-tcg/data"
import { autoRepairPlan, computePlanId, normalizePlanNumericFields, validateGamePlan } from "./validate.js"
import { collectPlanPatternStats } from "./pattern-stats.js"
import type { GamePlanV1 } from "./game-plan-v1.js"
import type { GamePlanV2 } from "./game-plan-v2.js"

/**
 * 去掉 **B4 近退化 warning**（path = `"rules"`）：它是「决策面形状」读数，与本文件逐条
 * 断言「字段存在性 / then 键」的用例无关——那些 fixture 刻意只有 1 条规则（最小复现），
 * 因而必然命中「决策面只有 1 个单元」的近退化判据。
 *
 * 过滤而不是给 fixture 加规则：加规则就不再是最小复现，也会掩盖两条判据的职责分工
 * （近退化判据本身的用例集中在 validate-script.test.ts 的「纯脚本树」一节）。
 */
const withoutNearDegenerate = <T extends { path: string; message: string }>(warnings: readonly T[]): T[] =>
  warnings.filter((w) => !(w.path === "rules" && w.message.startsWith("near-degenerate decision surface")))

function basePlan(): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "p",
    parentPlanId: null,
    createdAt: "2026-09-01T00:00:00.000Z",
    author: "test",
    context: { deckCode: "code", opponent: { kind: "mirror" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 5, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules: [
      {
        priority: 1,
        when: [],
        then: { action_case: "switchActive", target: "1605" as unknown as number },
        reason: "t",
      },
    ],
    fallback: { policy: "conservative" },
  }
}

describe("normalizePlanNumericFields target", () => {
  it('字符串化 defId target（"1605"）归一化为数字 1605', () => {
    const out = normalizePlanNumericFields(basePlan())
    const then = out.rules?.[0].then
    expect(typeof then?.target).toBe("number")
    expect(then?.target).toBe(1605)
  })

  it("字符串哨兵 opponent.active / opponent.benched 保持原样", () => {
    const plan = basePlan()
    plan.rules = [
      { priority: 1, when: [], then: { action_case: "useSkill", target: "opponent.active" }, reason: "t" },
      { priority: 2, when: [], then: { action_case: "playCard", target: "opponent.benched", card_def_id: 1 }, reason: "t" },
    ]
    const out = normalizePlanNumericFields(plan)
    expect(out.rules?.[0].then.target).toBe("opponent.active")
    expect(out.rules?.[1].then.target).toBe("opponent.benched")
  })
})

describe("GamePlanV2 reflexRules", () => {
  const v2Plan = (reflexRules?: unknown): GamePlanV2 => ({
    ...basePlan(),
    rules: [{ priority: 10, when: [], then: { action_case: "declareEnd" }, reason: "floor" }],
    version: "GamePlanV2",
    intents: [],
    ...(reflexRules !== undefined ? { reflexRules } : {}),
  }) as GamePlanV2

  it("严格模式接受合法 Tier 0 规则，省略与空数组完全等价", () => {
    const omitted = v2Plan()
    const empty = v2Plan([])
    const valid = v2Plan([{ priority: 1, when: [], then: { action_case: "useSkill", kills: true }, reason: "kill" }])
    const ctx = { deck: { characters: [1605], cards: [] } }
    expect(validateGamePlan(valid, ctx, { strictRaw: true }).issues).toEqual([])
    const reflexOnly = v2Plan([{ priority: 1, when: [], then: { action_case: "useSkill", kills: true }, reason: "kill" }])
    reflexOnly.rules = []
    expect(validateGamePlan(reflexOnly, ctx, { strictRaw: true }).issues).toEqual([])
    expect(validateGamePlan(empty, ctx, { strictRaw: true })).toEqual(validateGamePlan(omitted, ctx, { strictRaw: true }))
    expect(computePlanId(empty)).toBe(computePlanId(omitted))
    expect(computePlanId(valid)).not.toBe(computePlanId(omitted))
  })

  it("拒收非数组、非有限或重复 priority、未知字段与 insertBefore", () => {
    const ctx = { deck: { characters: [1605], cards: [] } }
    expect(validateGamePlan(v2Plan({}), ctx).issues.map((issue) => issue.path)).toContain("reflexRules")
    const invalid = v2Plan([
      { priority: Number.NaN, then: { action_case: "declareEnd" }, reason: "bad" },
      { priority: 1, then: { action_case: "declareEnd" }, reason: "a" },
      { priority: 1, then: { action_case: "declareEnd" }, reason: "b", typo: true },
      { priority: 2, then: { action_case: "declareEnd" }, reason: "c", insertBefore: "global:1" },
    ])
    const result = validateGamePlan(invalid, ctx, { strictRaw: true })
    for (const path of [
      "reflexRules[0].priority",
      "reflexRules[2].priority",
      "reflexRules[2].typo",
      "reflexRules[3].insertBefore",
    ]) expect(result.issues.map((issue) => issue.path)).toContain(path)
  })

  it("数值规范化与自动修复覆盖 reflexRules，且不新增省略字段", () => {
    const plan = v2Plan([{
      priority: "1",
      when: [{ field: "round", op: ">=", value: "2" }],
      then: { action_case: "switchActive", target: "1605" },
      reason: "normalized",
    }])
    const normalized = normalizePlanNumericFields(plan)
    expect(normalized.reflexRules?.[0].priority).toBe(1)
    expect(normalized.reflexRules?.[0].then.target).toBe(1605)
    expect(normalized.reflexRules?.[0].when?.[0]).toMatchObject({ value: 2 })
    expect(normalizePlanNumericFields(v2Plan())).not.toHaveProperty("reflexRules")

    const dead = v2Plan([{ priority: 1, then: { action_case: "playCard", card_def_id: 999999 }, reason: "dead" }])
    const repaired = autoRepairPlan(dead, { deck: { characters: [1605], cards: [] } })
    expect(repaired.plan.reflexRules).toEqual([])
    expect(repaired.dropped.some((entry) => entry.includes("rule(priority=1)"))).toBe(true)
  })
})

describe("validateGamePlan 字符串 target 防御", () => {
  it("normalize 未跑时，非法字符串 target 报 issue（可修复）", () => {
    const plan = basePlan()
    // 不调用 normalize，直接校验——字符串 target 应被拦下
    const r = validateGamePlan(plan, { deck: { characters: [1605], cards: [] } })
    expect(r.ok).toBe(false)
    const hit = r.issues.find((i) => i.path.endsWith("then.target"))
    expect(hit).toBeDefined()
    expect(hit?.repairable).toBe(true)
  })

  it("normalize 后合法数字 target 通过校验（无 target issue）", () => {
    const plan = normalizePlanNumericFields(basePlan())
    const r = validateGamePlan(plan, { deck: { characters: [1605], cards: [] } })
    const hit = r.issues.find((i) => i.path.endsWith("then.target"))
    expect(hit).toBeUndefined()
  })
})

describe("validateGamePlan skill_def_id", () => {
  const CTX = { deck: { characters: [1703], cards: [] } }
  const withThen = (then: unknown): GamePlanV1 => {
    const plan = basePlan()
    plan.context = { deckCode: "code", opponent: { kind: "mirror" } }
    plan.rules = [{ priority: 1, when: [], then: then as GamePlanV1["rules"][number]["then"], reason: "t" }]
    return plan
  }

  it("非数字 skill_def_id 报 issue", () => {
    const r = validateGamePlan(withThen({ action_case: "useSkill", skill_def_id: "17033" }), CTX)
    expect(r.ok).toBe(false)
    expect(r.issues.map((i) => i.path)).toContain("rules[0].then.skill_def_id")
  })

  it("skill_def_id 仅允许 useSkill（配 playCard 报 issue）", () => {
    const r = validateGamePlan(withThen({ action_case: "playCard", card_def_id: 1, skill_def_id: 17033 }), CTX)
    expect(r.issues.map((i) => i.path)).toContain("rules[0].then.skill_def_id")
  })

  it("skill_type + skill_def_id 同时给出不冲突（两个过滤都生效）", () => {
    const r = validateGamePlan(withThen({ action_case: "useSkill", skill_type: "elemental_skill", skill_def_id: 17033 }), CTX)
    expect(r.issues.filter((i) => i.path.includes("skill_"))).toEqual([])
  })
})

// 2026-09-19 费用修正传递 P1（c3）：allow_effectless 是 playCard 专用布尔逃生口
// （缺省 false = 匹配层跳过 willBeEffectless 候选）。
describe("validateGamePlan allow_effectless（c3 逃生口）", () => {
  const CTX = { deck: { characters: [1703], cards: [322008] } }
  const withThen = (then: unknown): GamePlanV1 => {
    const plan = basePlan()
    plan.rules = [{ priority: 1, when: [], then: then as GamePlanV1["rules"][number]["then"], reason: "t" }]
    return plan
  }

  it("playCard + boolean 放行（true / false 都无 issue）", () => {
    for (const v of [true, false]) {
      const r = validateGamePlan(withThen({ action_case: "playCard", card_def_id: 322008, allow_effectless: v }), CTX)
      expect(r.issues.filter((i) => i.path.includes("allow_effectless"))).toEqual([])
    }
  })

  it("非布尔报 issue（非可修复）", () => {
    const r = validateGamePlan(withThen({ action_case: "playCard", card_def_id: 322008, allow_effectless: "yes" }), CTX)
    const hit = r.issues.find((i) => i.path === "rules[0].then.allow_effectless")
    expect(hit?.message).toBe("allow_effectless must be a boolean")
    expect(r.ok).toBe(false)
  })

  it("仅 playCard 可用：配 useSkill / declareEnd 报 issue", () => {
    const skill = validateGamePlan(withThen({ action_case: "useSkill", allow_effectless: true }), CTX)
    expect(skill.issues.map((i) => `${i.path}: ${i.message}`))
      .toContain("rules[0].then.allow_effectless: allow_effectless only applies to playCard")
    const end = validateGamePlan(withThen({ action_case: "declareEnd", allow_effectless: true }), CTX)
    expect(end.issues.map((i) => i.path)).toContain("rules[0].then.allow_effectless")
  })

  it("缺省 / 显式 true 都不新增 issue（旧计划形状逐字节不变）", () => {
    const without = validateGamePlan(withThen({ action_case: "playCard", card_def_id: 322008 }), CTX)
    const withKey = validateGamePlan(withThen({ action_case: "playCard", card_def_id: 322008, allow_effectless: true }), CTX)
    // 合法新键不改变 issue 序列（与旧形状同一条通道）
    expect(withKey.issues).toEqual(without.issues)
    expect(without.issues.some((i) => i.path.includes("allow_effectless"))).toBe(false)
  })
})

describe("autoRepairPlan mulligan 空键规范化（P5，设计文档 §3.4 第二腿）", () => {
  const CTX = { deck: { characters: [1605], cards: [322008, 312010] } }
  const withMulligan = (mulligan: GamePlanV1["opening"]["mulligan"]): GamePlanV1 => {
    const plan = basePlan()
    plan.opening = { chooseActive: [], mulligan, reroll: [] }
    return plan
  }

  it("空 toss:{} 被删（keep 保留）——字节级规范化并记入 dropped", () => {
    const { plan, dropped } = autoRepairPlan(
      withMulligan([{ keep: { cardDefId: 322008 }, toss: {}, reason: "keep liyue" }]),
      CTX,
    )
    expect(plan.opening.mulligan).toEqual([{ keep: { cardDefId: 322008 }, reason: "keep liyue" }])
    expect(dropped).toEqual(["opening.mulligan[0]: removed empty toss {} (byte-level normalization, no semantic change)"])
  })

  it("空 keep:{} 被删（toss 保留）", () => {
    const { plan, dropped } = autoRepairPlan(
      withMulligan([{ keep: {}, toss: { cardDefId: 312010 }, reason: "toss this" }]),
      CTX,
    )
    expect(plan.opening.mulligan).toEqual([{ toss: { cardDefId: 312010 }, reason: "toss this" }])
    expect(dropped).toEqual(["opening.mulligan[0]: removed empty keep {} (byte-level normalization, no semantic change)"])
  })

  it("两键均有内容不动 / 只带单键不动（无 dropped）", () => {
    const entries: GamePlanV1["opening"]["mulligan"] = [
      { keep: { cardDefId: 322008 }, toss: { cardTag: "weapon" }, reason: "both non-empty" },
      { toss: { cardDefId: 312010 }, reason: "toss only" },
      { keep: { cardTag: "food" }, reason: "keep only" },
    ]
    const { plan, dropped } = autoRepairPlan(withMulligan(structuredClone(entries)), CTX)
    expect(plan.opening.mulligan).toEqual(entries)
    expect(dropped).toEqual([])
  })

  it("两键皆空：整条移除该 mulligan 条目并记 dropped（2026-09-13 口径：空条目整条移除）", () => {
    const { plan, dropped } = autoRepairPlan(withMulligan([{ keep: {}, toss: {}, reason: "no-op entry" }]), CTX)
    expect(plan.opening.mulligan).toEqual([])
    expect(dropped).toEqual([
      "opening.mulligan[0]: removed entry with no keep/toss selector (empty {} counts as absent; entry dropped — mulligan entry counts shift from 2026-09-13 on)",
    ])
    const r = validateGamePlan(plan, CTX)
    expect(r.issues.filter((i) => i.path.startsWith("opening.mulligan"))).toEqual([])
  })

  it("单键空条目（无另一键）：`{keep:{}}` 视为无 keep → 整条移除", () => {
    const { plan, dropped } = autoRepairPlan(withMulligan([{ keep: {}, reason: "no-op entry" }]), CTX)
    expect(plan.opening.mulligan).toEqual([])
    expect(dropped).toHaveLength(1)
    expect(dropped[0]).toContain("removed entry with no keep/toss selector")
    expect(validateGamePlan(plan, CTX).issues.filter((i) => i.path.startsWith("opening.mulligan"))).toEqual([])
  })

  it("validate 把空键当不存在：`{keep:{}}` 与 `{toss:{}}` 不再静默过闸（2026-09-13 判据同步）", () => {
    const keepOnly = validateGamePlan(withMulligan([{ keep: {}, reason: "no-op entry" }]), CTX)
    expect(keepOnly.issues.map((i) => `${i.path}: ${i.message}`)).toContain("opening.mulligan[0]: mulligan rule needs keep or toss")
    const tossOnly = validateGamePlan(withMulligan([{ toss: {}, reason: "no-op entry" }]), CTX)
    expect(tossOnly.issues.map((i) => i.path)).toContain("opening.mulligan[0]")
    // 反向护栏：真·单键（非空）与"另一键为空"的条目都不报 keep/toss 闸
    const mulliganPaths = (p: GamePlanV1) => validateGamePlan(p, CTX).issues.filter((i) => i.path.startsWith("opening.mulligan"))
    expect(mulliganPaths(withMulligan([{ keep: { cardDefId: 322008 }, reason: "keep" }]))).toEqual([])
    expect(mulliganPaths(withMulligan([{ keep: { cardDefId: 322008 }, toss: {}, reason: "keep" }]))).toEqual([])
  })

  it("多条目混合：空条目整条移除、其余条目原位保留（mulligan 条数口径变化）", () => {
    const { plan, dropped } = autoRepairPlan(withMulligan([
      { keep: { cardDefId: 322008 }, toss: {}, reason: "keep liyue, empty toss" },
      { keep: {}, toss: {}, reason: "no-op entry" },
      { toss: { cardDefId: 312010 }, reason: "toss only" },
    ]), CTX)
    expect(plan.opening.mulligan).toEqual([
      { keep: { cardDefId: 322008 }, reason: "keep liyue, empty toss" },
      { toss: { cardDefId: 312010 }, reason: "toss only" },
    ])
    expect(dropped).toHaveLength(2)
    expect(dropped[0]).toContain("removed empty toss {}")
    expect(dropped[1]).toContain("removed entry with no keep/toss selector")
    expect(validateGamePlan(plan, CTX).issues.filter((i) => i.path.startsWith("opening.mulligan"))).toEqual([])
  })

  it("不引入回归：空键删除不新增任何 validate issue", () => {
    const before = withMulligan([{ keep: { cardDefId: 322008 }, toss: {}, reason: "x" }])
    const after = autoRepairPlan(before, CTX).plan
    const paths = (p: GamePlanV1): string[] => validateGamePlan(p, CTX).issues.map((i) => i.path)
    expect(paths(after).filter((p) => p.startsWith("opening.mulligan"))).toEqual([])
    expect(paths(before).filter((p) => p.startsWith("opening.mulligan"))).toEqual([])
  })

  it("双保险：lint（P5 统计）仍报原始稿，规范化后归零", () => {
    const original = withMulligan([{ keep: { cardDefId: 322008 }, toss: {}, reason: "x" }])
    expect(collectPlanPatternStats(original).mulliganBoilerplate).toBe(1)
    const repaired = autoRepairPlan(original, CTX).plan
    expect(collectPlanPatternStats(repaired).mulliganBoilerplate).toBe(0)
  })

  it("既有修复项不受影响：引用非牌表卡的 mulligan 条目仍整条移除（不再记空键规范化）", () => {
    const { plan, dropped } = autoRepairPlan(withMulligan([{ keep: { cardDefId: 999999 }, toss: {}, reason: "dead" }]), CTX)
    expect(plan.opening.mulligan).toEqual([])
    expect(dropped).toEqual(["opening.mulligan: entry references card not in deck"])
  })
})

// ── 序列设施（F1/F2/F3/F4）校验与 F5 控制臂（on/off）───────────────────────

const SEQ_CTX = { deck: { characters: [1605], cards: [322008, 312010] } }

/** 一条覆盖全部四组设施的规则集（on 态应放行；flag 相互置位/引用以避开未设置警告） */
function seqRules(): GamePlanV1["rules"] {
  return [
    {
      priority: 1,
      when: [
        { field: "self.active.hasStatus.303300", op: "==", value: true },
        { field: "self.active.equipped.weapon", op: "==", value: true },
        { field: "self.summons.has.303210", op: "==", value: true },
        { field: "self.active.shield", op: ">=", value: 2 },
        { field: "self.characters.1605.shield", op: ">=", value: 0 },
        { field: "self.lastActionCase", op: "!=", value: "declareEnd" },
        { field: "self.skillUsedThisTurn.normal_attack", op: "==", value: false },
        { field: "self.cardPlayedThisTurn.322008", op: "==", value: false },
      ],
      then: { action_case: "useSkill", skill_type: "normal_attack" },
      sets: ["combo_ready"],
      setsTurn: ["buff_fed"],
      reason: "铺垫步：置 flag",
    },
    {
      priority: 2,
      when: [{
        anyOf: [
          { field: "plan.flag.combo_ready", op: "==", value: true },
          { field: "plan.turnFlag.buff_fed", op: "==", value: true },
          { field: "opponent.active.shield", op: ">=", value: 3 },
        ],
      }],
      then: { action_case: "declareEnd" },
      reason: "析取组 payoff",
    },
  ]
}

function seqPlan(rules: GamePlanV1["rules"], opening?: GamePlanV1["opening"]): GamePlanV1 {
  const plan = basePlan()
  plan.rules = rules
  if (opening) plan.opening = opening
  return plan
}

describe("validateGamePlan 序列设施（F5：on 放行 / off 拒收）", () => {
  it("on 态（默认）：新字段 + sets/setsTurn + anyOf 全部放行，ok=true 且无警告", () => {
    const r = validateGamePlan(seqPlan(seqRules()), SEQ_CTX)
    expect(r.issues).toEqual([])
    expect(r.warnings).toEqual([])
    expect(r.ok).toBe(true)
  })

  it("on 态显式传 { sequenceFields: true } 与缺省同口径", () => {
    expect(validateGamePlan(seqPlan(seqRules()), SEQ_CTX, { sequenceFields: true }).ok).toBe(true)
  })

  it("旧形态计划（无任何新设施）在 on/off 两态下判定完全一致", () => {
    const legacy = seqPlan([
      { priority: 1, when: [{ field: "round", op: ">=", value: 2 }], then: { action_case: "useSkill", skill_type: "normal_attack" }, reason: "t" },
      { priority: 2, when: [], then: { action_case: "playCard", card_def_id: 322008 }, reason: "t" },
    ])
    const on = validateGamePlan(legacy, SEQ_CTX)
    const off = validateGamePlan(legacy, SEQ_CTX, { sequenceFields: false })
    expect(on.ok).toBe(true)
    expect(off.ok).toBe(true)
    expect(off.issues).toEqual(on.issues)
    expect(off.warnings).toEqual(on.warnings)
  })

  it("off 态：F1/F2/F3 新字段按未知字段拒收（与现有非法字段同一条 issue 通道）", () => {
    const cases: Array<[string, GamePlanV1["rules"][number]["when"]]> = [
      ["plan.flag.combo_ready", [{ field: "plan.flag.combo_ready", op: "==", value: true }]],
      ["plan.turnFlag.buff_fed", [{ field: "plan.turnFlag.buff_fed", op: "==", value: true }]],
      ["self.lastActionCase", [{ field: "self.lastActionCase", op: "==", value: "useSkill" }]],
      ["self.skillUsedThisTurn.normal_attack", [{ field: "self.skillUsedThisTurn.normal_attack", op: "==", value: true }]],
      ["self.cardPlayedThisTurn.322008", [{ field: "self.cardPlayedThisTurn.322008", op: "==", value: true }]],
      // L1-10（F6）整局计数：作用域是整局（回合切换不清零），但仍是**序列设施**字段
      // ⇒ 与上列同一条 `--sequence-fields off` 拒收通道（缺省 on 态放行）
      ["self.cardPlayedThisGame.322008", [{ field: "self.cardPlayedThisGame.322008", op: ">=", value: 1 }]],
      ["self.tuningsThisGame", [{ field: "self.tuningsThisGame", op: ">=", value: 1 }]],
      ["opp.cardPlayedThisGame.322008", [{ field: "opp.cardPlayedThisGame.322008", op: ">=", value: 1 }]],
      ["self.active.hasStatus.303300", [{ field: "self.active.hasStatus.303300", op: "==", value: true }]],
      ["self.summons.has.303210", [{ field: "self.summons.has.303210", op: "==", value: true }]],
      ["self.active.equipped.weapon", [{ field: "self.active.equipped.weapon", op: "==", value: true }]],
      ["opponent.characters.1605.shield", [{ field: "opponent.characters.1605.shield", op: ">=", value: 1 }]],
    ]
    for (const [field, when] of cases) {
      const plan = seqPlan([
        { priority: 1, when, then: { action_case: "declareEnd" }, reason: "t" },
      ])
      const on = validateGamePlan(plan, SEQ_CTX)
      expect(on.ok).toBe(true)
      const off = validateGamePlan(plan, SEQ_CTX, { sequenceFields: false })
      expect(off.ok).toBe(false)
      const issue = off.issues.find((i) => i.path.endsWith(".field"))
      expect(issue?.message).toBe(`unknown field: ${field}`)
    }
  })

  it("off 态：sets / setsTurn 键按未知键拒收；on 态放行", () => {
    const withKeys: GamePlanV1["rules"] = [
      { priority: 1, when: [], then: { action_case: "declareEnd" }, sets: ["a"], setsTurn: ["b"], reason: "t" },
    ]
    const on = validateGamePlan(seqPlan(withKeys), SEQ_CTX)
    expect(on.issues).toEqual([])
    const off = validateGamePlan(seqPlan(withKeys), SEQ_CTX, { sequenceFields: false })
    expect(off.ok).toBe(false)
    expect(off.issues.map((i) => `${i.path}: ${i.message}`)).toEqual([
      "rules[0].sets: unknown key: sets (sequence fields are off)",
      "rules[0].setsTurn: unknown key: setsTurn (sequence fields are off)",
    ])
  })

  it("off 态：anyOf 形状按未知键拒收；on 态放行", () => {
    const withAnyOf: GamePlanV1["rules"] = [
      {
        priority: 1,
        when: [{ anyOf: [{ field: "round", op: ">=", value: 2 }, { field: "round", op: "==", value: 1 }] }],
        then: { action_case: "declareEnd" },
        reason: "t",
      },
    ]
    expect(validateGamePlan(seqPlan(withAnyOf), SEQ_CTX).ok).toBe(true)
    const off = validateGamePlan(seqPlan(withAnyOf), SEQ_CTX, { sequenceFields: false })
    expect(off.ok).toBe(false)
    expect(off.issues.map((i) => `${i.path}: ${i.message}`)).toEqual([
      "rules[0].when[0]: unknown key: anyOf (sequence fields are off)",
    ])
  })

  it("on 态：anyOf 成员必须合法（字段白名单 / op / value），且不得嵌套或为空", () => {
    const nested = seqPlan([{
      priority: 1,
      when: [{ anyOf: [{ anyOf: [{ field: "round", op: ">=", value: 1 }] } as never] }],
      then: { action_case: "declareEnd" },
      reason: "t",
    }])
    const rNested = validateGamePlan(nested, SEQ_CTX)
    expect(rNested.ok).toBe(false)
    expect(rNested.issues.map((i) => i.message)).toContain("anyOf members cannot be nested anyOf groups (flatten the members or split the rule)")

    const empty = seqPlan([{
      priority: 1,
      when: [{ anyOf: [] }],
      then: { action_case: "declareEnd" },
      reason: "t",
    }])
    const rEmpty = validateGamePlan(empty, SEQ_CTX)
    expect(rEmpty.ok).toBe(false)
    expect(rEmpty.issues.map((i) => `${i.path}: ${i.message}`)).toContain("rules[0].when[0].anyOf: anyOf must be a non-empty array of conditions")

    const badMember = seqPlan([{
      priority: 1,
      when: [{ anyOf: [{ field: "self.active.mana", op: ">=", value: 1 }] }],
      then: { action_case: "declareEnd" },
      reason: "t",
    }])
    const rBad = validateGamePlan(badMember, SEQ_CTX)
    expect(rBad.ok).toBe(false)
    expect(rBad.issues.map((i) => i.message)).toContain("unknown field: self.active.mana")

    const hybrid = seqPlan([{
      priority: 1,
      when: [{ anyOf: [{ field: "round", op: ">=", value: 1 }], field: "round", op: ">=", value: 1 } as never],
      then: { action_case: "declareEnd" },
      reason: "t",
    }])
    const rHybrid = validateGamePlan(hybrid, SEQ_CTX)
    expect(rHybrid.ok).toBe(false)
    expect(rHybrid.issues.map((i) => i.message)).toContain("an anyOf group must not also carry field/op/value")
  })

  it("flag 名 charset：非法名报 issue（路径带下标），合法名放行", () => {
    const bad = seqPlan([
      { priority: 1, when: [], then: { action_case: "declareEnd" }, sets: ["1bad"], setsTurn: ["Bad-Name"], reason: "t" },
    ])
    const r = validateGamePlan(bad, SEQ_CTX)
    expect(r.ok).toBe(false)
    expect(r.issues.map((i) => i.path)).toContain("rules[0].sets[0]")
    expect(r.issues.map((i) => i.path)).toContain("rules[0].setsTurn[0]")

    const notArray = seqPlan([
      { priority: 1, when: [], then: { action_case: "declareEnd" }, sets: "oops" as never, reason: "t" },
    ])
    const r2 = validateGamePlan(notArray, SEQ_CTX)
    expect(r2.ok).toBe(false)
    expect(r2.issues.map((i) => `${i.path}: ${i.message}`)).toContain("rules[0].sets: sets must be an array of flag names")

    const long = seqPlan([
      { priority: 1, when: [], then: { action_case: "declareEnd" }, sets: ["a".repeat(33)], reason: "t" },
    ])
    expect(validateGamePlan(long, SEQ_CTX).ok).toBe(false)

    const good = seqPlan([
      { priority: 1, when: [], then: { action_case: "declareEnd" }, sets: ["a"], setsTurn: ["Buff_Fed2"], reason: "t" },
    ])
    expect(validateGamePlan(good, SEQ_CTX).issues).toEqual([])
  })

  it("referenced-never-set：给 warning（不阻断，ok 仍为 true；分域检查）", () => {
    const plan = seqPlan([
      { priority: 1, when: [{ field: "plan.flag.ghost", op: "==", value: true }], then: { action_case: "declareEnd" }, reason: "t" },
      { priority: 2, when: [{ field: "plan.turnFlag.real_but_other_scope", op: "==", value: true }], then: { action_case: "useSkill" }, reason: "t" },
      { priority: 3, when: [], then: { action_case: "playCard", card_def_id: 322008 }, sets: ["real_but_other_scope"], reason: "置 game flag（不是 turn flag）" },
    ])
    const r = validateGamePlan(plan, SEQ_CTX)
    expect(r.ok).toBe(true)
    expect(r.issues).toEqual([])
    expect(r.warnings).toHaveLength(2)
    expect(r.warnings.some((w) => w.message.includes("plan.flag.ghost is never set"))).toBe(true)
    // 分域：game flag 不能喂 turnFlag 引用
    expect(r.warnings.some((w) => w.message.includes("plan.turnFlag.real_but_other_scope is never set"))).toBe(true)
    // 已置位的引用不告警
    expect(r.warnings.some((w) => w.message.includes("plan.flag.real_but_other_scope"))).toBe(false)

    // 反向护栏：置位与引用同域时无警告
    const okPlan = seqPlan([
      { priority: 1, when: [], then: { action_case: "playCard", card_def_id: 322008 }, setsTurn: ["fed"], reason: "t" },
      { priority: 2, when: [{ field: "plan.turnFlag.fed", op: "==", value: true }], then: { action_case: "declareEnd" }, reason: "t" },
    ])
    const okRes = validateGamePlan(okPlan, SEQ_CTX)
    expect(okRes.ok).toBe(true)
    expect(okRes.warnings).toEqual([])

    // off 态：字段本身就是 issue，不重复产出 warning
    const offRes = validateGamePlan(plan, SEQ_CTX, { sequenceFields: false })
    expect(offRes.ok).toBe(false)
    expect(offRes.warnings).toEqual([])
  })

  it("opening 三节不接受 sets/setsTurn（on 态措辞 / off 态未知键）", () => {
    const plan = seqPlan(
      [{ priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "t" }],
      {
        chooseActive: [{ characterDefId: 1605, sets: ["x"], reason: "t" } as never],
        mulligan: [{ keep: { cardDefId: 322008 }, setsTurn: ["y"], reason: "t" } as never],
        reroll: [{ keepElements: ["omni"], when: [], sets: ["z"], reason: "t" } as never],
      },
    )
    const on = validateGamePlan(plan, SEQ_CTX)
    expect(on.ok).toBe(false)
    expect(on.issues.map((i) => `${i.path}: ${i.message}`)).toEqual([
      "opening.chooseActive[0].sets: sets is only allowed on rules (opening entries cannot write flags in v1)",
      "opening.mulligan[0].setsTurn: setsTurn is only allowed on rules (opening entries cannot write flags in v1)",
      "opening.reroll[0].sets: sets is only allowed on rules (opening entries cannot write flags in v1)",
    ])
    const off = validateGamePlan(plan, SEQ_CTX, { sequenceFields: false })
    expect(off.issues.map((i) => i.message)).toEqual([
      "unknown key: sets (sequence fields are off)",
      "unknown key: setsTurn (sequence fields are off)",
      "unknown key: sets (sequence fields are off)",
    ])
  })

  it("normalizePlanNumericFields：anyOf 成员与顶层原子同通道归一化", () => {
    const plan = seqPlan([{
      priority: 1,
      when: [
        { field: "round", op: ">=", value: "2" },
        { anyOf: [{ field: "dice.total", op: ">=", value: "3" }, { field: "round", op: "==", value: "1" }] },
      ],
      then: { action_case: "declareEnd" },
      reason: "t",
    }])
    const out = normalizePlanNumericFields(plan)
    const when = out.rules?.[0].when ?? []
    expect((when[0] as { value: unknown }).value).toBe(2)
    const group = when[1] as { anyOf: Array<{ value: unknown }> }
    expect(group.anyOf.map((c) => c.value)).toEqual([3, 1])
  })

  it("F3 实体字段可静态回放（不降级）：validate 只做字段闸，不存在性不误判", () => {
    // opponent.characters.<defId> 引用对手牌表外的角色仍按既有通道报"not in opponent deck"
    const plan = seqPlan([{
      priority: 1,
      when: [{ field: "opponent.characters.9999.shield", op: ">=", value: 1 }],
      then: { action_case: "declareEnd" },
      reason: "t",
    }])
    const r = validateGamePlan(plan, { deck: SEQ_CTX.deck, opponentDeck: { characters: [1605], cards: [] } })
    expect(r.ok).toBe(false)
    expect(r.issues.some((i) => i.message.includes("character 9999 not in opponent deck"))).toBe(true)
  })
})

// ── P0-3：实体变量比较 / 夜魂快捷域 / maxHealth / combatStatus 存在性 ─────────
//
// 白名单的**单一来源**是 fields.ts（`isKnownPlanField` 按 `sequenceFields` 分臂），
// validate 侧只经该函数取判定，故本组测试机检的是"validate 通道与白名单同步"：
// 四个新形态 on 态合法、off 态按 `unknown field: <field>` 拒收（与既有非法字段同通道）、
// 旧非法形态在两态下都拒收。

describe("validateGamePlan P0-3 新字段形态（on 合法 / off 拒收 / 非法形态恒拒收）", () => {
  /** 四个新形态各一条规则（夜间/实体/战斗状态/属性上限），then 取 declareEnd 无副作用 */
  const P03_ON_RULES: Array<[string, GamePlanV1["rules"][number]["when"]]> = [
    ["self.supports.322003.var.material", [{ field: "self.supports.322003.var.material", op: ">=", value: 2 }]],
    ["opponent.summons.114081.var.usage", [{ field: "opponent.summons.114081.var.usage", op: ">=", value: 1 }]],
    ["self.active.status.312004.var.usage", [{ field: "self.active.status.312004.var.usage", op: ">=", value: 1 }]],
    ["self.characters.1605.status.114072.var.chakra", [{ field: "self.characters.1605.status.114072.var.chakra", op: ">=", value: 1 }]],
    ["opponent.combatStatus.111041.var.duration", [{ field: "opponent.combatStatus.111041.var.duration", op: ">=", value: 1 }]],
    ["self.characters.1605.nightsoul", [{ field: "self.characters.1605.nightsoul", op: ">=", value: 2 }]],
    ["opponent.active.nightsoul", [{ field: "opponent.active.nightsoul", op: ">=", value: 1 }]],
    ["self.combatStatus.has.111031", [{ field: "self.combatStatus.has.111031", op: "==", value: true }]],
    ["opponent.combatStatus.has.111031", [{ field: "opponent.combatStatus.has.111031", op: "==", value: false }]],
  ]

  it("on 态（缺省）：四个新形态全部放行，无 issue", () => {
    for (const [field, when] of P03_ON_RULES) {
      const r = validateGamePlan(seqPlan([{ priority: 1, when, then: { action_case: "declareEnd" }, reason: "t" }]), SEQ_CTX)
      expect([field, r.issues]).toEqual([field, []])
      expect(r.ok).toBe(true)
    }
  })

  it("off 态（--sequence-fields off）：四个新形态按 unknown field 拒收（同一条 issue 通道与措辞）", () => {
    for (const [field, when] of P03_ON_RULES) {
      const plan = seqPlan([{ priority: 1, when, then: { action_case: "declareEnd" }, reason: "t" }])
      const off = validateGamePlan(plan, SEQ_CTX, { sequenceFields: false })
      expect(off.ok).toBe(false)
      expect(off.issues.find((i) => i.path.endsWith(".field"))?.message).toBe(`unknown field: ${field}`)
    }
  })

  it("旧非法形态仍拒收（两态一致）：语序/缺段/区名/charset 错法一个不漏", () => {
    const illegal = [
      "self.supports.322003.var",
      "self.supports.var.material",
      "self.supports.322003.variable.material",
      "self.supports.322003.var.1material",
      "self.supports.322003.var.material-2",
      "self.characters.1605.var.material",
      "self.active.hasStatus.312004.var.usage",
      "self.characters.1605.hasStatus.114072.var.chakra",
      "self.combatStatus.has.111041.var.duration",
      "self.active.nightsouls",
      "self.nightsoul",
      "self.combatStatuses.has.111031",
      "self.active.maxhealth",
      "self.active.maxHp",
      "self.characters.1605.health",
    ]
    for (const field of illegal) {
      const plan = seqPlan([{
        priority: 1,
        when: [{ field, op: ">=", value: 1 }],
        then: { action_case: "declareEnd" },
        reason: "t",
      }])
      for (const opts of [undefined, { sequenceFields: false }] as const) {
        const r = validateGamePlan(plan, SEQ_CTX, opts)
        expect([field, r.ok]).toEqual([field, false])
        expect(r.issues.find((i) => i.path.endsWith(".field"))?.message).toBe(`unknown field: ${field}`)
      }
    }
  })

  it("maxHealth 属基础组：on/off 两态都合法（不是序列设施字段）", () => {
    const fields = [
      "self.active.maxHealth",
      "self.characters.1605.maxHealth",
      "opponent.active.maxHealth",
    ]
    for (const field of fields) {
      const plan = seqPlan([{
        priority: 1,
        when: [{ field, op: ">=", value: 11 }],
        then: { action_case: "declareEnd" },
        reason: "t",
      }])
      expect([field, validateGamePlan(plan, SEQ_CTX).issues]).toEqual([field, []])
      expect([field, validateGamePlan(plan, SEQ_CTX, { sequenceFields: false }).issues]).toEqual([field, []])
    }
  })

  it("<defId> 归属语义校验沿用既有通道：characters.<defId>.nightsoul 不在牌表 → 死规则 issue", () => {
    const plan = seqPlan([{
      priority: 1,
      when: [{ field: "opponent.characters.9999.nightsoul", op: ">=", value: 1 }],
      then: { action_case: "declareEnd" },
      reason: "t",
    }])
    const r = validateGamePlan(plan, { deck: SEQ_CTX.deck, opponentDeck: { characters: [1605], cards: [] } })
    expect(r.ok).toBe(false)
    expect(r.issues.some((i) => i.message.includes("character 9999 not in opponent deck"))).toBe(true)
    // 牌表内角色（1605）不报归属 issue
    const ok = validateGamePlan(seqPlan([{
      priority: 1,
      when: [{ field: "self.characters.1605.nightsoul", op: ">=", value: 2 }],
      then: { action_case: "declareEnd" },
      reason: "t",
    }]), SEQ_CTX)
    expect(ok.issues).toEqual([])
  })

  it("$ 动态引用指向新形态：白名单放行，非法形态引用仍拒收", () => {
    const known = seqPlan([{
      priority: 1,
      when: [{ field: "self.summons.114081.var.usage", op: "==", value: "$self.supports.322003.var.material" }],
      then: { action_case: "declareEnd" },
      reason: "t",
    }])
    expect(validateGamePlan(known, SEQ_CTX).issues).toEqual([])
    expect(validateGamePlan(known, SEQ_CTX, { sequenceFields: false }).issues.map((i) => i.message)).toContain(
      "unknown field: self.summons.114081.var.usage",
    )

    // 白名单是**形状**判定：变量名是否存在由运行时求值决定（不存在 ⇒ undefined ⇒ 条件假），
    // 故 `…var.materia` 这类拼写仍是合法字段；非法形状（语序错）才走 $field 通道
    const unknownRef = seqPlan([{
      priority: 1,
      when: [{ field: "self.summons.114081.var.usage", op: "==", value: "$self.supports.322003.variable.material" }],
      then: { action_case: "declareEnd" },
      reason: "t",
    }])
    expect(validateGamePlan(unknownRef, SEQ_CTX).issues.map((i) => `${i.path}: ${i.message}`)).toContain(
      "rules[0].when[0].value: unknown $field reference: self.supports.322003.variable.material",
    )
  })

  it("anyOf 成员内同样走新白名单（on 放行 / off 整组按 anyOf 未知键拒收）", () => {
    const plan = seqPlan([{
      priority: 1,
      when: [{ anyOf: [
        { field: "self.supports.322003.var.material", op: ">=", value: 2 },
        { field: "self.combatStatus.has.111031", op: "==", value: true },
      ] }],
      then: { action_case: "declareEnd" },
      reason: "t",
    }])
    expect(validateGamePlan(plan, SEQ_CTX).issues).toEqual([])
    // off 态：anyOf 形状在成员上闸之前就被整组拒收（既有 F5 口径，逐字节不变）
    const off = validateGamePlan(plan, SEQ_CTX, { sequenceFields: false })
    expect(off.issues.map((i) => `${i.path}: ${i.message}`)).toEqual([
      "rules[0].when[0]: unknown key: anyOf (sequence fields are off)",
    ])
  })
})

// ── P2-8 / P2-9（2026-09-20）新 schema 键的 validate 面 ─────────────────────
// 口径：
// - `opening.mulligan[].when`（P2-8）走与规则链**同一** validateWhen 白名单通道，
//   off 态（sequenceFields=false）只影响 anyOf 形状，字段本身是基础组。
// - `selectCard[]`（P2-9）为增量可选键：形态非法（非数组 / choose 两键皆无 / 类型错 /
//   空 reason / sets-setsTurn）恒拒收；`choose.cardDefId` **不按牌表校核**
//   （候选可以是牌表外的 adventureSpot / 生成卡）。
//
// 基座：basePlan() 的 then.target 是**字符串化** defId（专供 target 归一化测试），
// 会带一条既有的 repairable issue ⇒ 本组改用 cleanPlan()（declareEnd，零 issue 基座），
// 好让"新键不新增 issue"的断言是逐字面 `[]`。
const cleanPlan = (): GamePlanV1 => {
  const plan = basePlan()
  plan.rules = [{ priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "t" }]
  return plan
}

describe("P2-8 mulligan when（validate 通道 + 旧形状不变）", () => {
  const CTX = { deck: { characters: [1605], cards: [322008, 312010] } }
  const withMulligan = (mulligan: GamePlanV1["opening"]["mulligan"]): GamePlanV1 => {
    const plan = cleanPlan()
    plan.opening = { chooseActive: [], mulligan, reroll: [] }
    return plan
  }
  const mulliganIssues = (p: GamePlanV1, opts?: { sequenceFields?: boolean }) =>
    validateGamePlan(p, CTX, opts).issues.filter((i) => i.path.startsWith("opening.mulligan"))

  it("when 合法字段放行（when + keep/toss 组合无 issue）", () => {
    const r = validateGamePlan(withMulligan([
      { when: [{ field: "round", op: "==", value: 0 }], toss: { cardDefId: 322008 }, reason: "起手换" },
    ]), CTX)
    expect(r.issues).toEqual([])
    expect(r.ok).toBe(true)
  })

  it("缺省 when（旧形状）逐字节不变：issue 序列与无 when 时完全一致", () => {
    const without = withMulligan([{ toss: { cardDefId: 322008 }, reason: "t" }])
    const withUndefined = withMulligan([{ when: undefined, toss: { cardDefId: 322008 }, reason: "t" }])
    expect(validateGamePlan(withUndefined, CTX).issues).toEqual(validateGamePlan(without, CTX).issues)
    expect(mulliganIssues(without)).toEqual([])
  })

  it("when 非法字段 / 非法 op / 非法值类型走同一 issue 通道拒收", () => {
    const bad = mulliganIssues(withMulligan([
      { when: [{ field: "self.active.mana", op: ">=", value: 1 }], toss: { cardDefId: 322008 }, reason: "t" },
    ]))
    expect(bad.map((i) => i.message)).toContain("unknown field: self.active.mana")
    const badOp = mulliganIssues(withMulligan([
      { when: [{ field: "round", op: "=~", value: 1 }], toss: { cardDefId: 322008 }, reason: "t" } as never,
    ]))
    expect(badOp.some((i) => i.message.startsWith("unknown op:"))).toBe(true)
    const badValue = mulliganIssues(withMulligan([
      { when: [{ field: "round", op: "==", value: {} as never }], toss: { cardDefId: 322008 }, reason: "t" },
    ]))
    expect(badValue.some((i) => i.message.startsWith("invalid value type:"))).toBe(true)
    // when 非数组
    const notArray = mulliganIssues(withMulligan([
      { when: { field: "round", op: "==", value: 0 } as never, toss: { cardDefId: 322008 }, reason: "t" },
    ]))
    expect(notArray).toContainEqual(expect.objectContaining({ path: "opening.mulligan[0].when", message: "when must be an array" }))
  })

  it("off 态（sequenceFields=false）：when 里 anyOf 仍按既有口径整组拒收，基础字段照旧合法", () => {
    const plan = withMulligan([
      { when: [{ anyOf: [{ field: "round", op: "==", value: 0 }] }], toss: { cardDefId: 322008 }, reason: "t" },
    ])
    const off = mulliganIssues(plan, { sequenceFields: false })
    expect(off.map((i) => i.message)).toContain("unknown key: anyOf (sequence fields are off)")
  })

  it("mulligan 条目仍不接受 sets / setsTurn（非 DecisionRuleV1）", () => {
    const withFlag = withMulligan([
      { when: [{ field: "round", op: "==", value: 0 }], toss: { cardDefId: 322008 }, reason: "t", sets: ["x"] } as never,
    ])
    expect(mulliganIssues(withFlag).some((i) => i.path === "opening.mulligan[0].sets")).toBe(true)
  })
})

describe("P2-9 selectCard schema（接受 / 拒收 / 旧形状不变）", () => {
  const CTX = { deck: { characters: [1605], cards: [322008, 312010] } }
  const withSelectCard = (selectCard: unknown): GamePlanV1 => {
    const plan = cleanPlan()
    return { ...plan, selectCard } as GamePlanV1
  }
  const scIssues = (p: GamePlanV1, opts?: { sequenceFields?: boolean }) =>
    validateGamePlan(p, CTX, opts).issues.filter((i) => i.path.startsWith("selectCard"))

  it("合法形态放行：cardDefId / cardTag / when 组合", () => {
    for (const rule of [
      { choose: { cardDefId: 322008 }, reason: "拿 322008" },
      { choose: { cardTag: "weapon" }, reason: "拿武器" },
      { when: [{ field: "round", op: ">=", value: 2 }], choose: { cardDefId: 322008, cardTag: "weapon" }, reason: "残局" },
      // 牌表外的 defId（adventureSpot 一类）刻意**不**拒收
      { choose: { cardDefId: 331804 }, reason: "探险选点（不在牌表）" },
    ]) {
      const r = validateGamePlan(withSelectCard([rule]), CTX)
      expect([rule, r.issues]).toEqual([rule, []])
      expect(r.ok).toBe(true)
    }
  })

  it("缺省 / 空数组：旧计划形状逐字节不变（无 issue）", () => {
    const absent = validateGamePlan(cleanPlan(), CTX)
    expect(absent.issues).toEqual([])
    const empty = validateGamePlan(withSelectCard([]), CTX)
    expect(empty.issues).toEqual(absent.issues)
    // 空数组不改变 planId 之外的任何东西；键存在但为空数组仍是合法形状
    expect(empty.ok).toBe(true)
  })

  it("非法形态恒拒收：非数组 / choose 两键皆无或空对象 / 类型错 / 空 reason", () => {
    const notArray = scIssues(withSelectCard({ choose: { cardDefId: 1 }, reason: "t" }))
    expect(notArray).toContainEqual(expect.objectContaining({ path: "selectCard", message: "must be an array" }))

    const noChoose = scIssues(withSelectCard([{ reason: "t" }]))
    expect(noChoose).toContainEqual(expect.objectContaining({ path: "selectCard[0].choose", message: "choose needs cardDefId or cardTag" }))
    const emptyChoose = scIssues(withSelectCard([{ choose: {}, reason: "t" }]))
    expect(emptyChoose).toContainEqual(expect.objectContaining({ path: "selectCard[0].choose", message: "choose needs cardDefId or cardTag" }))

    const badDef = scIssues(withSelectCard([{ choose: { cardDefId: "322008" }, reason: "t" }]))
    expect(badDef).toContainEqual(expect.objectContaining({ path: "selectCard[0].choose.cardDefId", message: "must be a finite number" }))
    const badTag = scIssues(withSelectCard([{ choose: { cardTag: "" }, reason: "t" }]))
    expect(badTag).toContainEqual(expect.objectContaining({ path: "selectCard[0].choose.cardTag", message: "must be a non-empty string" }))

    const noReason = scIssues(withSelectCard([{ choose: { cardDefId: 322008 } }]))
    expect(noReason).toContainEqual(expect.objectContaining({ path: "selectCard[0].reason", message: "reason is required" }))
  })

  it("when 非法字段拒收（与规则链同一白名单）；sets / setsTurn 被拒（非 DecisionRuleV1）", () => {
    const badWhen = scIssues(withSelectCard([
      { when: [{ field: "self.active.mana", op: ">=", value: 1 }], choose: { cardDefId: 322008 }, reason: "t" },
    ]))
    expect(badWhen.map((i) => i.message)).toContain("unknown field: self.active.mana")
    const withFlags = scIssues(withSelectCard([
      { choose: { cardDefId: 322008 }, reason: "t", sets: ["x"], setsTurn: ["y"] } as never,
    ]))
    expect(withFlags.map((i) => i.path)).toEqual(expect.arrayContaining(["selectCard[0].sets", "selectCard[0].setsTurn"]))
  })

  it("GamePlanV2 走同一通道（Omit<GamePlanV1> 继承 selectCard 键）", () => {
    const v2 = { ...withSelectCard([{ choose: { cardDefId: 322008 }, reason: "t" }]), version: "GamePlanV2" } as never
    expect(scIssues(v2)).toEqual([])
    const bad = { ...withSelectCard([{ choose: {}, reason: "t" }]), version: "GamePlanV2" } as never
    expect(scIssues(bad).some((i) => i.path === "selectCard[0].choose")).toBe(true)
  })
})

describe("P2-8/P2-9 数值字段规范化（LLM 字符串化 id / 字面量）", () => {
  it("selectCard.choose.cardDefId 与两组 when 的字面量一并归一化", () => {
    const plan = basePlan()
    plan.opening = {
      chooseActive: [],
      mulligan: [{ when: [{ field: "round", op: "==", value: "0" as never }], toss: { cardDefId: "322008" as never }, reason: "t" }],
      reroll: [],
    }
    const out = normalizePlanNumericFields({
      ...plan,
      selectCard: [{
        when: [{ field: "round", op: ">=", value: "2" as never }],
        choose: { cardDefId: "322008" as never },
        reason: "t",
      }],
    })
    expect(out.opening.mulligan[0].when?.[0]).toEqual({ field: "round", op: "==", value: 0 })
    expect(out.opening.mulligan[0].toss?.cardDefId).toBe(322008)
    expect(out.selectCard?.[0].when?.[0]).toEqual({ field: "round", op: ">=", value: 2 })
    expect(out.selectCard?.[0].choose.cardDefId).toBe(322008)
  })

  it("selectCard 单对象（LLM 把数组写成对象）被数组化；缺省键不被新增", () => {
    const out = normalizePlanNumericFields({
      ...basePlan(),
      selectCard: { choose: { cardTag: "weapon" }, reason: "t" },
    } as unknown as GamePlanV1)
    expect(Array.isArray(out.selectCard)).toBe(true)
    expect(out.selectCard).toHaveLength(1)
    const untouched = normalizePlanNumericFields(basePlan())
    expect("selectCard" in untouched).toBe(false)
  })

  it("$ 动态引用不被数值化（保持字符串）", () => {
    const out = normalizePlanNumericFields({
      ...basePlan(),
      selectCard: [{
        when: [{ field: "self.active.hp", op: "<=", value: "$opp.threat.maxDamage" }],
        choose: { cardDefId: 322008 },
        reason: "t",
      }],
    } as unknown as GamePlanV1)
    expect(out.selectCard?.[0].when?.[0]).toEqual({ field: "self.active.hp", op: "<=", value: "$opp.threat.maxDamage" })
  })
})

// ── 2026-09-19 oracle-free 审计 F7/F8 ─────────────────────────────────────────
//
// F7 = when 侧引用存在性（defId / tag / 实体变量名槽位）；F8 = then 侧
// card_tag / require_tag / prefer_reaction（类型 + action_case 适用性 + 闭词表）。
// 审计口径：`hand.hasCard.999999 == true` + `hand.countWithTag.doesnotexist >= 1`
// 与 `{action_case:"useSkill", card_tag:"also_bogus"}` 此前全部静默过闸
// （validate 以为 fields-lint 管存在性，lint 头注又明写"不重复 validate 的存在性检查"）。
//
// 词表真值源 = 真实 @gi-tcg/data 版本数据（`getData(CURRENT_VERSION)`）：
// 判据读的正是运行时那条取数路径（`gameData.entities` / `gameData.attachments`），
// 故本组用真实数据而非桩表；fixture（实体 defId / 变量名 / tag / 牌 id）也从数据里
// **反查**，避免版本漂移把测试写死（反查不到 = 显式抛错，不静默跳过）。

const F7_F8_DATA = getData(CURRENT_VERSION)

/** 从真实数据里取第一个满足条件的实体定义（找不到 = 抛错，暴露数据漂移） */
function entityOfType(type: string, opts: { withVar?: boolean } = {}) {
  for (const def of F7_F8_DATA.entities.values()) {
    if (def.type !== type) continue
    if (opts.withVar === true && def.visibleVarName === null) continue
    if (opts.withVar === false && def.visibleVarName !== null) continue
    return def
  }
  throw new Error(`test fixture missing: no ${type} entity (withVar=${String(opts.withVar)}) in ${CURRENT_VERSION} data`)
}

/** 数据里已知的某个实体 tag（小写）——tag 词表 = 实体 tag 全集，取哪个都合法 */
function anyEntityTag(): string {
  for (const def of F7_F8_DATA.entities.values()) {
    for (const tag of def.tags) return String(tag).toLowerCase()
  }
  throw new Error(`test fixture missing: ${CURRENT_VERSION} data has no entity tags`)
}

const F7_CHARACTER = Array.from(F7_F8_DATA.characters.keys())[0]
const F7_CARD = entityOfType("eventCard")
const F7_CARD_OTHER = Array.from(F7_F8_DATA.entities.values())
  .find((def) => def.type === "eventCard" && def.id !== F7_CARD.id)!
const F7_SUPPORT_VAR = entityOfType("support", { withVar: true })
const F7_SUPPORT_NO_VAR = entityOfType("support", { withVar: false })
const F7_SUMMON = entityOfType("summon")
const F7_STATUS = entityOfType("status")
const F7_TAG = anyEntityTag()
const F7_ATTACHMENT = Array.from(F7_F8_DATA.attachments.keys())[0]
/** 覆盖全部槽位判据的基座：牌表 = 一张真实 eventCard，附版本数据词表 */
const F7_CTX = { deck: { characters: [F7_CHARACTER], cards: [F7_CARD.id] }, data: F7_F8_DATA }
/** 无版本数据的基座（牌 defId 槽位降级为 warning、实体/tag 槽位整批跳过） */
const F7_CTX_NO_DATA = { deck: { characters: [F7_CHARACTER], cards: [F7_CARD.id] } }

/** 单规则计划（when 缺省 = 恒真），context 声明 CURRENT_VERSION 以对齐 CLI 取数路径 */
function probePlan(when: unknown, then?: unknown): GamePlanV1 {
  const plan = cleanPlan()
  plan.context = { deckCode: "code", opponent: { kind: "mirror" }, gameVersion: CURRENT_VERSION }
  plan.rules = [{
    priority: 1,
    when: when as GamePlanV1["rules"][number]["when"],
    then: (then ?? { action_case: "declareEnd" }) as GamePlanV1["rules"][number]["then"],
    reason: "t",
  }]
  return plan
}

describe("F7 when 侧引用存在性（审计最小复现 + 全形态判据）", () => {
  const planWith = (field: string, op = "==", value: unknown = true) => probePlan([{ field, op, value }])
  const issueOf = (plan: GamePlanV1, ctx: typeof F7_CTX | typeof F7_CTX_NO_DATA = F7_CTX) =>
    validateGamePlan(plan, ctx).issues.find((i) => i.path === "rules[0].when[0].field")

  it("最小复现固化：hand.hasCard.999999 + hand.countWithTag.doesnotexist ⇒ 两条 fatal issue", () => {
    // 前提自检：999999 确实既不在真实数据里也不在牌表里
    expect(F7_F8_DATA.entities.has(999999)).toBe(false)
    expect(F7_F8_DATA.attachments.has(999999)).toBe(false)
    const r = validateGamePlan(probePlan([
      { field: "hand.hasCard.999999", op: "==", value: true },
      { field: "hand.countWithTag.doesnotexist", op: ">=", value: 1 },
    ]), F7_CTX)
    expect(r.ok).toBe(false)
    expect(r.issues.map((i) => i.path)).toEqual(["rules[0].when[0].field", "rules[0].when[1].field"])
    expect(r.issues.every((i) => i.repairable === false)).toBe(true)
    expect(r.issues[0].message).toContain("card 999999 is not in your deck and not a card definition in")
    expect(r.issues[0].message).toContain("can never be true")
    expect(r.issues[1].message).toContain('unknown tag "doesnotexist"')
    expect(r.issues[1].message).toContain("constant 0")
  })

  it("牌 defId 槽位：牌表内 / 数据已知（引擎生成牌通道）放行，牌表外且数据未知拒收", () => {
    // 牌表内
    expect(validateGamePlan(planWith(`hand.hasCard.${F7_CARD.id}`), F7_CTX).issues).toEqual([])
    expect(validateGamePlan(planWith(`self.cardPlayedThisTurn.${F7_CARD.id}`), F7_CTX).issues).toEqual([])
    // 牌表外但数据里存在（adventure 支援 createHandCard 一类可把它放进手牌）⇒ 宁可漏报
    expect(validateGamePlan(planWith(`hand.hasCard.${F7_CARD_OTHER.id}`), F7_CTX).issues).toEqual([])
    // cardPlayedThisTurn 同一判据（牌表外 + 数据外）
    expect(issueOf(planWith("self.cardPlayedThisTurn.999999"))?.message).toContain("card 999999 is not in your deck")
  })

  it("手牌附着 defId 槽位：三个形态都按 commons 附着词表判（201/202/204/206/207/208）", () => {
    const ok = [
      `hand.attached.${F7_ATTACHMENT}`,
      `hand.countAttached.${F7_ATTACHMENT}`,
      `hand.${F7_CARD.id}.attached.${F7_ATTACHMENT}`,
    ]
    for (const field of ok) expect([field, validateGamePlan(planWith(field), F7_CTX).issues]).toEqual([field, []])
    for (const field of ["hand.attached.999999", "hand.countAttached.999999", `hand.${F7_CARD.id}.attached.999999`]) {
      expect([field, issueOf(planWith(field))?.message])
        .toEqual([field, expect.stringContaining("attachment 999999 is not defined in")])
    }
    // 卡 defId 与附着 defId 两腿独立：卡在牌表外 + 附着不存在 → 两条 issue
    const both = validateGamePlan(planWith("hand.999999.attached.999999"), F7_CTX)
    expect(both.issues).toHaveLength(2)
    expect(both.issues.map((i) => i.path)).toEqual(["rules[0].when[0].field", "rules[0].when[0].field"])
    expect(both.issues[0].message).toContain("card 999999")
    expect(both.issues[1].message).toContain("attachment 999999")
  })

  it("实体 defId 槽位：存在性 + 区归属（hasStatus 只校存在性，装备/状态同区不误判）", () => {
    // hasStatus：character.entity 里 status 与装备都在，故只判存在性
    expect(validateGamePlan(planWith(`self.active.hasStatus.${F7_STATUS.id}`), F7_CTX).issues).toEqual([])
    expect(issueOf(planWith("opponent.characters.999999.hasStatus.999999"))?.message)
      .toContain("entity 999999 is not defined in")
    // summons / supports / combatStatus：区归属可判（type 与所在区域必须一致）
    expect(validateGamePlan(planWith(`self.summons.has.${F7_SUMMON.id}`), F7_CTX).issues).toEqual([])
    expect(validateGamePlan(planWith(`opponent.supports.has.${F7_SUPPORT_VAR.id}`), F7_CTX).issues).toEqual([])
    expect(issueOf(planWith(`self.summons.has.${F7_SUPPORT_VAR.id}`))?.message)
      .toContain(`entity ${F7_SUPPORT_VAR.id} is a support`)
    expect(issueOf(planWith(`self.supports.has.${F7_SUMMON.id}`))?.message)
      .toContain(`entity ${F7_SUMMON.id} is a summon`)
    expect(issueOf(planWith(`self.combatStatus.has.${F7_SUPPORT_VAR.id}`))?.message)
      .toContain("combatStatus area")
    expect(issueOf(planWith("self.combatStatus.has.999999"))?.message).toContain("entity 999999 is not defined in")
  })

  it("实体变量名槽位：只暴露 visibleVarName 一个变量（不匹配 = 恒 unknown ⇒ 死条件）", () => {
    const vis = F7_SUPPORT_VAR.visibleVarName as string
    expect(validateGamePlan(planWith(`self.supports.${F7_SUPPORT_VAR.id}.var.${vis}`, ">=", 1), F7_CTX).issues).toEqual([])
    expect(issueOf(planWith(`self.supports.${F7_SUPPORT_VAR.id}.var.not_the_exposed_one`, ">=", 1))?.message)
      .toContain(`exposes the visible variable "${vis}" only`)
    expect(issueOf(planWith(`opponent.summons.${F7_SUMMON.id}.var.not_the_exposed_one`, ">=", 1))?.message)
      .toContain(`exposes the visible variable "${F7_SUMMON.visibleVarName}" only`)
    // 不暴露任何变量的实体 ⇒ 任何 var.<name> 都是死的
    expect(issueOf(planWith(`self.supports.${F7_SUPPORT_NO_VAR.id}.var.material`, ">=", 1))?.message)
      .toContain("exposes no visible variable")
    // 实体本身不存在 / 区归属不符（同一通道）
    expect(issueOf(planWith("self.summons.999999.var.usage", ">=", 1))?.message)
      .toContain("entity 999999 is not defined in")
    expect(issueOf(planWith(`self.summons.${F7_SUPPORT_VAR.id}.var.material`, ">=", 1))?.message)
      .toContain(`entity ${F7_SUPPORT_VAR.id} is a support`)
  })

  it("角色附着与战斗状态变量：真实 defId / visibleVarName 过闸，装备附着不按 status 类型误拒", () => {
    const expected: Array<[number, string, string]> = [
      [312004, "equipment", "usage"],
      [114072, "status", "chakra"],
      [111071, "combatStatus", "usage"],
      [111041, "combatStatus", "duration"],
      [113031, "combatStatus", "duration"],
      [113032, "combatStatus", "duration"],
    ]
    for (const [id, type, name] of expected) {
      expect(F7_F8_DATA.entities.get(id)?.type).toBe(type)
      expect(F7_F8_DATA.entities.get(id)?.visibleVarName).toBe(name)
    }

    const valid = [
      "self.active.status.312004.var.usage",
      `self.characters.${F7_CHARACTER}.status.114072.var.chakra`,
      "opponent.active.status.114072.var.chakra",
      "self.combatStatus.111071.var.usage",
      "self.combatStatus.111041.var.duration",
      "opponent.combatStatus.113031.var.duration",
      "self.combatStatus.113032.var.duration",
    ]
    for (const field of valid) {
      expect([field, validateGamePlan(planWith(field, ">=", 1), F7_CTX, { strictRaw: true }).issues]).toEqual([field, []])
    }

    expect(issueOf(planWith("self.active.status.312004.var.duration", ">=", 1))?.message)
      .toContain('exposes the visible variable "usage" only')
    expect(issueOf(planWith("self.active.status.999999.var.usage", ">=", 1))?.message)
      .toContain("entity 999999 is not defined in")
    expect(issueOf(planWith(`self.active.status.${F7_SUPPORT_NO_VAR.id}.var.material`, ">=", 1))?.message)
      .toContain("exposes no visible variable")
    expect(issueOf(planWith("self.combatStatus.312004.var.usage", ">=", 1))?.message)
      .toContain("combatStatus area")
    expect(issueOf(planWith("self.combatStatus.111041.var.usage", ">=", 1))?.message)
      .toContain('exposes the visible variable "duration" only')
  })

  it("hand.countCard 与 hasCard 共用牌表 / 造牌逃生口，但严格模式只接受数字比较", () => {
    const field = `hand.countCard.${F7_CARD.id}`
    expect(validateGamePlan(planWith(field, ">=", 2), F7_CTX, { strictRaw: true }).issues).toEqual([])
    expect(validateGamePlan(planWith(`hand.countCard.${F7_CARD_OTHER.id}`, "==", 0), F7_CTX).issues).toEqual([])
    expect(issueOf(planWith("hand.countCard.999999", ">=", 1))?.message)
      .toContain("card 999999 is not in your deck")

    const noData = validateGamePlan(planWith("hand.countCard.999999", ">=", 1), F7_CTX_NO_DATA)
    expect(noData.ok).toBe(true)
    expect(noData.issues).toEqual([])
    expect(withoutNearDegenerate(noData.warnings).map((warning) => warning.path)).toEqual(["rules[0].when[0].field"])

    const boolValue = validateGamePlan(planWith(field, "==", true), F7_CTX, { strictRaw: true })
    expect(boolValue.issues.map((issue) => issue.path)).toContain("rules[0].when[0].value")
    expect(boolValue.issues.find((issue) => issue.path === "rules[0].when[0].value")?.message)
      .toContain("requires a number value")
    const numericRef = planWith(field, "==", `$hand.countCard.${F7_CARD_OTHER.id}`)
    expect(validateGamePlan(numericRef, F7_CTX, { strictRaw: true }).issues).toEqual([])
    const booleanRef = planWith(field, "==", `$hand.hasCard.${F7_CARD_OTHER.id}`)
    expect(validateGamePlan(booleanRef, F7_CTX, { strictRaw: true }).issues.map((issue) => issue.path))
      .toContain("rules[0].when[0].value")
  })

  it("Wave 1 reflexRules 复用新字段与数字类型校验，不发生通道回归", () => {
    const v2 = {
      ...probePlan([]),
      version: "GamePlanV2",
      intents: [],
      reflexRules: [{
        priority: 1,
        when: [
          { field: "self.active.status.312004.var.usage", op: ">=", value: 1 },
          { field: `hand.countCard.${F7_CARD.id}`, op: ">=", value: 2 },
        ],
        then: { action_case: "declareEnd" },
        reason: "tier0",
      }],
    } as unknown as GamePlanV1
    expect(validateGamePlan(v2, F7_CTX, { strictRaw: true }).issues).toEqual([])
  })

  it("tag 槽位：hand.countWithTag / *.equipped.<tag> 按实体 tag 全集（小写比较域）", () => {
    expect(validateGamePlan(planWith(`hand.countWithTag.${F7_TAG}`, ">=", 1), F7_CTX).issues).toEqual([])
    expect(validateGamePlan(planWith(`self.active.equipped.${F7_TAG}`), F7_CTX).issues).toEqual([])
    expect(issueOf(planWith("hand.countWithTag.invented_tag", ">=", 1))?.message)
      .toContain('unknown tag "invented_tag"')
    expect(issueOf(planWith("opponent.active.equipped.invented_tag"))?.message)
      .toContain('unknown tag "invented_tag"')
    // 角色 tag（元素/国家）不是实体 tag ⇒ 这两个槽位永不匹配，属于死条件
    expect(issueOf(planWith("hand.countWithTag.pyro", ">=", 1))?.message).toContain('unknown tag "pyro"')
  })

  it("anyOf 成员同样走新判据（形状与存在性两条通道都覆盖）", () => {
    const anyOf = probePlan([{ anyOf: [{ field: "hand.hasCard.999999", op: "==", value: true }] }])
    expect(anyOf.rules?.[0].when?.[0] && "anyOf" in anyOf.rules[0].when[0]).toBe(true)
    expect(validateGamePlan(anyOf, F7_CTX).issues.map((i) => i.path)).toEqual(["rules[0].when[0].anyOf[0].field"])
  })

  it("无版本数据（缺 ctx.data）：牌 defId 槽位降级为劝告性 warning（不阻断），实体/tag 槽位整批跳过", () => {
    const cardOnly = validateGamePlan(planWith("hand.hasCard.999999"), F7_CTX_NO_DATA)
    expect(cardOnly.ok).toBe(true)
    expect(cardOnly.issues).toEqual([])
    const fieldWarnings = withoutNearDegenerate(cardOnly.warnings)
    expect(fieldWarnings.map((w) => w.path)).toEqual(["rules[0].when[0].field"])
    expect(fieldWarnings[0].message).toContain("suspected dead rule")
    // 有版本数据 ⇒ 同一坏 id 转为硬 issue（两档判据的唯一差别）
    expect(validateGamePlan(planWith("hand.hasCard.999999"), F7_CTX).ok).toBe(false)
    for (const field of [
      "self.summons.has.999999",
      "self.combatStatus.has.999999",
      "self.active.hasStatus.999999",
      "hand.countWithTag.doesnotexist",
      "hand.attached.999999",
      "self.summons.999999.var.usage",
      "self.active.status.999999.var.usage",
      "self.combatStatus.999999.var.duration",
      "self.active.equipped.invented_tag",
    ]) {
      const r = validateGamePlan(planWith(field), F7_CTX_NO_DATA)
      expect([field, r.issues, withoutNearDegenerate(r.warnings)]).toEqual([field, [], []])
    }
  })

  it("--sequence-fields off：序列族字段已按 unknown field 拒收 ⇒ 不再叠加存在性 issue（基础字段照旧校核）", () => {
    const off = validateGamePlan(planWith("self.summons.has.999999"), F7_CTX, { sequenceFields: false })
    expect(off.issues.map((i) => `${i.path}: ${i.message}`))
      .toEqual(["rules[0].when[0].field: unknown field: self.summons.has.999999"])
    // hand.hasCard 属基础字段（不受 --sequence-fields 影响）⇒ off 态仍走存在性硬闸
    expect(validateGamePlan(planWith("hand.hasCard.999999"), F7_CTX, { sequenceFields: false }).issues).toHaveLength(1)
    expect(validateGamePlan(planWith("hand.countCard.999999", ">=", 1), F7_CTX, { sequenceFields: false }).issues).toHaveLength(1)
  })

  it("GamePlanV2 意图局部规则走同一通道（F7 不因 V2 分支漏判）", () => {
    const v2 = {
      ...probePlan([{ field: "round", op: ">=", value: 1 }]),
      version: "GamePlanV2",
      intents: [{
        id: "open",
        entry_priority: 1,
        rules: [{
          priority: 1,
          when: [{ field: "hand.hasCard.999999", op: "==", value: true }],
          then: { action_case: "declareEnd" },
          reason: "t",
        }],
      }],
    } as unknown as GamePlanV1
    expect(validateGamePlan(v2, F7_CTX).issues.map((i) => i.path)).toContain("intents[0].rules[0].when[0].field")
  })
})

describe("F8 then 侧 card_tag / require_tag / prefer_reaction（审计最小复现 + 闭词表）", () => {
  const thenIssues = (then: unknown, ctx: typeof F7_CTX | typeof F7_CTX_NO_DATA = F7_CTX) =>
    validateGamePlan(probePlan([], then), ctx).issues

  it("最小复现固化：playCard + card_tag: totally_bogus_tag ⇒ 闭词表 issue", () => {
    const issues = thenIssues({ action_case: "playCard", card_tag: "totally_bogus_tag" })
    expect(issues).toHaveLength(1)
    expect(issues[0].path).toBe("rules[0].then.card_tag")
    expect(issues[0].message).toContain('unknown card_tag "totally_bogus_tag"')
    expect(issues[0].message).toContain("no playCard candidate can ever match")
    expect(issues[0].repairable).toBe(false)
  })

  it("最小复现固化：useSkill + card_tag（schema 注明 playCard-only）⇒ 适用性 issue", () => {
    const issues = thenIssues({ action_case: "useSkill", card_tag: "also_bogus" })
    expect(issues.map((i) => `${i.path}: ${i.message}`))
      .toEqual(["rules[0].then.card_tag: card_tag only applies to playCard"])
    for (const action_case of ["switchActive", "declareEnd", "elementalTuning"]) {
      expect(thenIssues({ action_case, require_tag: "weapon" }).map((i) => i.path))
        .toEqual(["rules[0].then.require_tag"])
    }
  })

  it("require_tag 与 card_tag 同口径（词表 / 适用性 / 类型）", () => {
    expect(thenIssues({ action_case: "playCard", require_tag: "totally_bogus" })[0]?.message)
      .toContain('unknown require_tag "totally_bogus"')
    expect(thenIssues({ action_case: "playCard", card_tag: 42 as never })[0]?.message)
      .toContain("card_tag must be a non-empty string")
    expect(thenIssues({ action_case: "playCard", require_tag: "" })[0]?.message)
      .toContain("require_tag must be a non-empty string")
  })

  it("合法写法不误报：闭词表内的 tag（大小写不敏感）+ 组合键", () => {
    const cases = [
      { action_case: "playCard", card_def_id: F7_CARD.id },
      { action_case: "playCard", card_tag: F7_TAG },
      { action_case: "playCard", require_tag: F7_TAG.toUpperCase() },
      { action_case: "playCard", card_tag: "food", require_tag: "weapon" },
      { action_case: "playCard", card_tag: "weapon", target: F7_CHARACTER, allow_effectless: true },
    ]
    for (const then of cases) expect([then, thenIssues(then)]).toEqual([then, []])
  })

  it("无版本数据时词表腿跳过（适用性/类型腿照旧），有数据时同一写法被点名", () => {
    expect(thenIssues({ action_case: "playCard", card_tag: "totally_bogus_tag" }, F7_CTX_NO_DATA)).toEqual([])
    expect(thenIssues({ action_case: "useSkill", card_tag: "totally_bogus_tag" }, F7_CTX_NO_DATA).map((i) => i.path))
      .toEqual(["rules[0].then.card_tag"])
  })

  it("prefer_reaction：类型腿是硬 issue（运行时崩溃风险），词表腿是劝告性 warning（软偏好静默失效）", () => {
    // 与 prompts/plan-schema-spec.md 的 Full value set 逐字对齐（防词表漂移）
    const documented = [
      "melt", "vaporize", "overloaded", "superconduct", "electro_charged", "frozen",
      "swirl_cryo", "swirl_hydro", "swirl_pyro", "swirl_electro",
      "crystallize_cryo", "crystallize_hydro", "crystallize_pyro", "crystallize_electro",
      "burning", "bloom", "quicken", "lunar_electro_charged", "lunar_bloom",
    ]
    expect(thenIssues({ action_case: "useSkill", prefer_reaction: documented })).toEqual([])
    expect(thenIssues({ action_case: "useSkill", prefer_reaction: documented.map((r) => r.toUpperCase()) })).toEqual([])
    // 空的软偏好 = no-op（不报）
    expect(thenIssues({ action_case: "useSkill", prefer_reaction: [] })).toEqual([])
    // 未知反应名：只给 warning（不阻断——规则本身仍照常命中，只是该偏好静默失效）
    const spelled = validateGamePlan(
      probePlan([], { action_case: "useSkill", prefer_reaction: ["melt", "overload"] }),
      F7_CTX,
    )
    expect(spelled.ok).toBe(true)
    expect(spelled.issues).toEqual([])
    const spellWarnings = withoutNearDegenerate(spelled.warnings)
    expect(spellWarnings).toHaveLength(1)
    expect(spellWarnings[0].path).toBe("rules[0].then.prefer_reaction[1]")
    expect(spellWarnings[0].message).toContain("unknown reaction: overload")
    expect(spellWarnings[0].message).toContain("melt / vaporize")
    // 类型腿（非数组 / 非字符串元素）是硬 issue：运行时 `.some` / `toLowerCase` 会抛
    expect(thenIssues({ action_case: "useSkill", prefer_reaction: "melt" as never })[0]?.path)
      .toBe("rules[0].then.prefer_reaction")
    const badElement = thenIssues({ action_case: "useSkill", prefer_reaction: [7 as never] })
    expect(badElement[0]?.path).toBe("rules[0].then.prefer_reaction[0]")
    expect(badElement[0]?.message).toContain("must be strings")
  })

  it("合法形态逐字节不新增 issue（旧计划形状回归）", () => {
    const then = { action_case: "playCard", card_def_id: F7_CARD.id, card_tag: F7_TAG, require_tag: F7_TAG, allow_effectless: true }
    const withKeys = validateGamePlan(probePlan([], then), F7_CTX)
    const withoutKeys = validateGamePlan(probePlan([], { action_case: "playCard", card_def_id: F7_CARD.id }), F7_CTX)
    expect(withKeys.issues).toEqual(withoutKeys.issues)
    expect(withKeys.issues).toEqual([])
    expect(withKeys.warnings).toEqual(withoutKeys.warnings)
  })

  it("GamePlanV2 意图局部规则走同一通道（F8 不因 V2 分支漏判）", () => {
    const v2 = {
      ...probePlan([{ field: "round", op: ">=", value: 1 }]),
      version: "GamePlanV2",
      intents: [{
        id: "open",
        entry_priority: 1,
        rules: [{
          priority: 1,
          when: [{ field: "round", op: ">=", value: 1 }],
          then: { action_case: "useSkill", card_tag: "totally_bogus_tag" },
          reason: "t",
        }],
      }],
    } as unknown as GamePlanV1
    expect(validateGamePlan(v2, F7_CTX).issues.map((i) => i.path)).toContain("intents[0].rules[0].then.card_tag")
  })
})

// 2026-09-29：`then.discard`（调和弃牌规格，仅 elementalTuning）。
// 四层判据：适用性 → 顶层形状 + 未知子键 → 子键类型 → defId/tag 域腿。
describe("validateGamePlan then.discard（调和弃牌规格）", () => {
  const CTX = { deck: { characters: [1703], cards: [330002, 332004] } }
  const withThen = (then: unknown): GamePlanV1 => {
    const plan = basePlan()
    plan.rules = [{ priority: 1, when: [], then: then as GamePlanV1["rules"][number]["then"], reason: "t" }]
    return plan
  }
  const paths = (r: ReturnType<typeof validateGamePlan>): string[] => r.issues.map((i) => i.path)

  it("合法形态零 issue（各子键齐全）", () => {
    const r = validateGamePlan(withThen({
      action_case: "elementalTuning",
      discard: { allow_def_ids: [330002], allow_tags: ["item"], forbid_def_ids: [332004], forbid_tags: ["action"], duplicates_only: true, prefer: [330002, "*"] },
    }), CTX)
    expect(r.issues).toEqual([])
    expect(withoutNearDegenerate(r.warnings)).toEqual([])
  })

  it("仅 elementalTuning 可用：配 useSkill / declareEnd 报 issue", () => {
    for (const action_case of ["useSkill", "declareEnd", "playCard", "switchActive"]) {
      const r = validateGamePlan(withThen({ action_case, discard: { duplicates_only: true } }), CTX)
      expect(paths(r)).toContain("rules[0].then.discard")
      expect(r.issues.find((i) => i.path === "rules[0].then.discard")?.message).toBe("discard only applies to elementalTuning")
    }
  })

  it("未知子键拒收（拼错的键静默失效 = 负收益调和的温床）", () => {
    const r = validateGamePlan(withThen({ action_case: "elementalTuning", discard: { forbid_def_id: [330002] } }), CTX)
    const hit = r.issues.find((i) => i.path === "rules[0].then.discard.forbid_def_id")
    expect(hit?.message).toContain("unknown discard key")
  })

  it("顶层非对象报 issue", () => {
    for (const v of [[], "dup", 3, null]) {
      const r = validateGamePlan(withThen({ action_case: "elementalTuning", discard: v }), CTX)
      expect(paths(r)).toContain("rules[0].then.discard")
    }
  })

  it("空数组与非法元素类型逐项报 issue", () => {
    const empty = validateGamePlan(withThen({ action_case: "elementalTuning", discard: { allow_def_ids: [] } }), CTX)
    expect(paths(empty)).toContain("rules[0].then.discard.allow_def_ids")
    const bad = validateGamePlan(withThen({ action_case: "elementalTuning", discard: { allow_def_ids: ["330002"], forbid_def_ids: [1.5] } }), CTX)
    expect(paths(bad)).toContain("rules[0].then.discard.allow_def_ids[0]")
    expect(paths(bad)).toContain("rules[0].then.discard.forbid_def_ids[0]")
  })

  it("defId 不在牌表 ⇒ 可修复 issue（弃不了手里没有的牌）", () => {
    const r = validateGamePlan(withThen({ action_case: "elementalTuning", discard: { forbid_def_ids: [999999] } }), CTX)
    const hit = r.issues.find((i) => i.path === "rules[0].then.discard.forbid_def_ids[0]")
    expect(hit?.message).toContain("not in deck")
    expect(hit?.repairable).toBe(true)
  })

  it("duplicates_only 非布尔报 issue", () => {
    const r = validateGamePlan(withThen({ action_case: "elementalTuning", discard: { duplicates_only: "yes" } }), CTX)
    expect(paths(r)).toContain("rules[0].then.discard.duplicates_only")
  })

  it("prefer 只接受 defId 或 \"*\"（数字串报 issue；空数组报 issue）", () => {
    const quoted = validateGamePlan(withThen({ action_case: "elementalTuning", discard: { prefer: ["330002"] } }), CTX)
    expect(paths(quoted)).toContain("rules[0].then.discard.prefer[0]")
    const empty = validateGamePlan(withThen({ action_case: "elementalTuning", discard: { prefer: [] } }), CTX)
    expect(paths(empty)).toContain("rules[0].then.discard.prefer")
    const ok = validateGamePlan(withThen({ action_case: "elementalTuning", discard: { prefer: [330002, "*"] } }), CTX)
    expect(ok.issues).toEqual([])
  })

  it("tag 词表腿：未知 tag 报 issue；真实词表里的 tag 放行（无 ctx.data 时整腿跳过，宁漏不误判）", () => {
    const noVocab = validateGamePlan(withThen({ action_case: "elementalTuning", discard: { allow_tags: ["totally_bogus"] } }), CTX)
    expect(noVocab.issues.filter((i) => i.path.includes("allow_tags"))).toEqual([])
    const vocab = { deck: { characters: [1703], cards: [330002] }, data: F7_F8_DATA } as unknown as Parameters<typeof validateGamePlan>[1]
    const bad = validateGamePlan(withThen({ action_case: "elementalTuning", discard: { allow_tags: ["totally_bogus"] } }), vocab)
    expect(paths(bad)).toContain("rules[0].then.discard.allow_tags[0]")
    const good = validateGamePlan(withThen({ action_case: "elementalTuning", discard: { allow_tags: [anyEntityTag()] } }), vocab)
    expect(good.issues.filter((i) => i.path.includes("allow_tags"))).toEqual([])
  })
})

// 2026-09-29：fallback.policy = baseline（启发式兜底）在本管线**不使用** ⇒ 非阻断 warning。
describe("validateGamePlan fallback.policy baseline（启发式禁用口径）", () => {
  /** 干净计划：basePlan 的 fixture 规则带字符串 target，会引入无关 issue */
  const cleanPlan = (policy: "baseline" | "conservative" | "declare_end"): GamePlanV1 => {
    const plan = basePlan()
    plan.rules = [{ priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "t" }]
    plan.fallback = { policy }
    return plan
  }
  it("baseline 给 warning 而非 issue（历史归档不回归）", () => {
    const r = validateGamePlan(cleanPlan("baseline"), { deck: { characters: [1703], cards: [] } })
    expect(r.ok).toBe(true)
    expect(r.issues.filter((i) => i.path === "fallback.policy")).toEqual([])
    expect(r.warnings.map((i) => i.path)).toContain("fallback.policy")
  })
  it("conservative / declare_end 无 warning", () => {
    for (const policy of ["conservative", "declare_end"] as const) {
      const r = validateGamePlan(cleanPlan(policy), { deck: { characters: [1703], cards: [] } })
      expect(r.warnings.filter((i) => i.path === "fallback.policy")).toEqual([])
    }
  })
})

// ── L1-3/L1-5 K1b：`then.scoreWeights` / 顶层 `values` 的增量可选判据 ─────────
//
// 判据口径（本 describe 机检）：
// ① **增量可选**：两个键都不写（全部旧产物）⇒ 零 issue/warning delta；
// ② 合法值放行（闭词表内的特征名 / 合法键语法）；
// ③ 非法值拒收（形态 / 闭子键集 / 类型 / 范围）——畸形声明在运行时会静默降级，
//    所以类型腿是硬 issue（同 `then.discard` 的纪律）。
describe("L1-3/L1-5 K1b：scoreWeights / values 的增量可选判据", () => {
  const K1B_CTX = { deck: { characters: [1703], cards: [330002] } }
  const planWithThen = (then: unknown, values?: unknown): GamePlanV1 => {
    const plan = basePlan()
    plan.rules = [{ priority: 1, when: [], then: then as GamePlanV1["rules"][number]["then"], reason: "t" }]
    if (values !== undefined) (plan as unknown as Record<string, unknown>).values = values
    return plan
  }
  const pathsOf = (plan: GamePlanV1) => validateGamePlan(plan, K1B_CTX).issues.map((i) => i.path)

  it("两个键都缺省 ⇒ 零 issue（旧产物不回归）", () => {
    const r = validateGamePlan(planWithThen({ action_case: "declareEnd" }), K1B_CTX)
    expect(r.issues).toEqual([])
    expect(withoutNearDegenerate(r.warnings)).toEqual([])
  })

  it("合法 scoreWeights 全键放行", () => {
    const r = validateGamePlan(planWithThen({
      action_case: "useSkill",
      scoreWeights: {
        damage: 2,
        cost: -1,
        clamp: true,
        killBonus: 3,
        feature: [{ name: "declared_value", weight: 1 }, { name: "clamped_kills", weight: 4 }],
      },
    }), K1B_CTX)
    expect(r.issues).toEqual([])
  })

  it("scoreWeights 非法形态 / 未知子键 / 非有限权重 ⇒ 拒收", () => {
    expect(pathsOf(planWithThen({ action_case: "useSkill", scoreWeights: 3 }))).toContain("rules[0].then.scoreWeights")
    expect(pathsOf(planWithThen({ action_case: "useSkill", scoreWeights: [] }))).toContain("rules[0].then.scoreWeights")
    expect(pathsOf(planWithThen({ action_case: "useSkill", scoreWeights: { dmg: 1 } }))).toContain("rules[0].then.scoreWeights.dmg")
    const featureAsKey = validateGamePlan(planWithThen({ action_case: "useSkill", scoreWeights: { kills: 1 } }), K1B_CTX)
    expect(featureAsKey.ok).toBe(false)
    expect(featureAsKey.issues[0]?.path).toBe("rules[0].then.scoreWeights.kills")
    expect(featureAsKey.issues[0]?.message).toContain("feature[].name")
    expect(featureAsKey.issues[0]?.message).toContain("rejected")
    expect(featureAsKey.issues[0]?.message).toContain("not ignored")
    expect(pathsOf(planWithThen({ action_case: "useSkill", scoreWeights: { damage: "2" } }))).toContain("rules[0].then.scoreWeights.damage")
    // JSON 里的 1e999 会被 parse 成 Infinity（M4 同款口径）
    expect(pathsOf(planWithThen({ action_case: "useSkill", scoreWeights: { killBonus: Number.POSITIVE_INFINITY } })))
      .toContain("rules[0].then.scoreWeights.killBonus")
    expect(pathsOf(planWithThen({ action_case: "useSkill", scoreWeights: { clamp: "yes" } }))).toContain("rules[0].then.scoreWeights.clamp")
  })

  it("scoreWeights.feature 非法条目 ⇒ 拒收（空数组 / 未知名字 / 缺权重 / 未知子键）", () => {
    const p = (feature: unknown) => pathsOf(planWithThen({ action_case: "useSkill", scoreWeights: { feature } }))
    expect(p([])).toContain("rules[0].then.scoreWeights.feature")
    expect(p([{ name: "bogus", weight: 1 }])).toContain("rules[0].then.scoreWeights.feature[0].name")
    expect(p([{ name: "preview_damage", weight: "x" }])).toContain("rules[0].then.scoreWeights.feature[0].weight")
    expect(p([{ name: "preview_damage" }])).toContain("rules[0].then.scoreWeights.feature[0].weight")
    expect(p([{ name: "preview_damage", weight: 1, extra: 2 }])).toContain("rules[0].then.scoreWeights.feature[0].extra")
    expect(p(["x"])).toContain("rules[0].then.scoreWeights.feature[0]")
  })

  it("合法 values（defId / tag 两种键）放行；不做牌表存在性", () => {
    const r = validateGamePlan(planWithThen({ action_case: "declareEnd" }, {
      "defId:330002": { value: 2, perDie: -0.5 },
      "tag:food": { value: 1 },
      "defId:999999": { value: 5 }, // 不在牌表 / 数据里：宁漏不误判（与 selectCard.choose 同口径）
    }), K1B_CTX)
    expect(r.issues).toEqual([])
  })

  it("values 非法形态 / 键语法 / 条目 ⇒ 拒收", () => {
    const withValues = (values: unknown) => pathsOf(planWithThen({ action_case: "declareEnd" }, values))
    expect(withValues([])).toContain("values")
    expect(withValues({ "xyz": { value: 1 } })).toContain("values.xyz")
    expect(withValues({ "defId:0": { value: 1 } })).toContain("values.defId:0")
    expect(withValues({ "defId:abc": { value: 1 } })).toContain("values.defId:abc")
    expect(withValues({ "tag:Bogus": { value: 1 } })).toContain("values.tag:Bogus")
    expect(withValues({ "defId:330002": 3 })).toContain("values.defId:330002")
    expect(withValues({ "defId:330002": { perDie: 1 } })).toContain("values.defId:330002.value")
    expect(withValues({ "defId:330002": { value: "3" } })).toContain("values.defId:330002.value")
    expect(withValues({ "defId:330002": { value: 1, extra: 2 } })).toContain("values.defId:330002.extra")
    expect(withValues({ "defId:330002": { value: 1, perDie: Number.NaN } })).toContain("values.defId:330002.perDie")
  })

  it("合法判据是硬 issue（ok=false）：畸形 scoreWeights 不放行", () => {
    const r = validateGamePlan(planWithThen({ action_case: "useSkill", scoreWeights: { damage: "x" } }), K1B_CTX)
    expect(r.ok).toBe(false)
    expect(r.issues.every((i) => i.repairable === false)).toBe(true)
  })
})

// ── 2026-10-22「后台料理 / combatFood」批：数字 target 必须有逐目标候选 ─────────────
// 背景（output/plan-oneshot/_benchfood-probe-20261022/REPORT.md 判定 ②）：`.combatFood()`
// 类「全体生效」料理（唐杜尔烤鸡 333011 / 黄油蟹蟹 333012）不挂 target getter ⇒ 引擎只
// 产出 `targetIds` 恒空的候选 ⇒ 计划里写数字 target 的规则**永久零命中**（原 10 局里
// global:31 共 15 次 thenMiss / 0 次命中）。普通 food（莲花酥 333003，走 `.food()`）相反：
// 每个未饱腹我方角色各一个候选 ⇒ 数字 target = 后台角色 defId 是**有效**写法（C 臂命中）。
//
// 判据取数 = `ctx.data`（版本词表）里的卡牌定义 skills 的 `initiativeSkillConfig.getTarget`；
// 无 `ctx.data` ⇒ 整腿跳过（宁漏不误判，与 F7 槽位腿同纪律）。
describe("combatFood 死规则检测（playCard 数字 target 必须有逐目标候选）", () => {
  const COMBAT_FOOD = 333011 // 唐杜尔烤鸡（combatFood：全体生效，无 target getter）
  const BUTTER_CRAB = 333012 // 黄油蟹蟹（同上）
  const NORMAL_FOOD = 333003 // 莲花酥（food：每个未饱腹我方角色一个候选）
  const SELF_CHAR = F7_CHARACTER
  type FoodCtx = Parameters<typeof validateGamePlan>[1]
  const foodCtx = (cards: number[]): FoodCtx => ({ deck: { characters: [SELF_CHAR], cards }, data: F7_F8_DATA })
  const planWithFood = (cardDefId: number, target: number | string) => {
    const plan = cleanPlan()
    plan.context = { deckCode: "code", opponent: { kind: "mirror" }, gameVersion: CURRENT_VERSION }
    plan.rules = [{
      priority: 1,
      when: [],
      then: { action_case: "playCard", card_def_id: cardDefId, target } as GamePlanV1["rules"][number]["then"],
      reason: "t",
    }]
    return plan
  }
  const targetIssues = (plan: GamePlanV1, ctx: FoodCtx) =>
    validateGamePlan(plan, ctx).issues.filter((i) => i.path === "rules[0].then.target")

  it("前提自检：333011 / 333012 无逐目标候选，333003 有", () => {
    // 这三条是判据的数据前提（数据漂移时先红在这里，而不是让检测静默失效）
    for (const id of [COMBAT_FOOD, BUTTER_CRAB]) {
      const def = F7_F8_DATA.entities.get(id)
      expect(def).toBeDefined()
      expect(def?.tags.map(String)).toContain("food")
    }
    expect(F7_F8_DATA.entities.get(NORMAL_FOOD)?.tags.map(String)).toContain("food")
  })

  it("(a) combatFood + 数字 target ⇒ hard issue（死规则，可机械删 target）", () => {
    for (const cardDefId of [COMBAT_FOOD, BUTTER_CRAB]) {
      const r = validateGamePlan(planWithFood(cardDefId, SELF_CHAR), foodCtx([cardDefId]))
      expect(r.ok).toBe(false)
      const hits = targetIssues(planWithFood(cardDefId, SELF_CHAR), foodCtx([cardDefId]))
      expect(hits).toHaveLength(1)
      expect(hits[0].message).toContain("has no per-target candidates")
      expect(hits[0].message).toContain("this rule can never match")
      expect(hits[0].message).toContain("remove then.target")
      expect(hits[0].repairable).toBe(true)
    }
  })

  it("(b) 普通 food（莲花酥）+ 数字 target ⇒ 通过（后台喂养是有效写法）", () => {
    const plan = planWithFood(NORMAL_FOOD, SELF_CHAR)
    const r = validateGamePlan(plan, foodCtx([NORMAL_FOOD]))
    expect(targetIssues(plan, foodCtx([NORMAL_FOOD]))).toEqual([])
    expect(r.issues).toEqual([])
    expect(r.ok).toBe(true)
  })

  it("无版本数据（ctx.data 缺省）⇒ 整腿跳过（宁漏不误判，旧路径零 issue delta）", () => {
    const plan = planWithFood(COMBAT_FOOD, SELF_CHAR)
    expect(targetIssues(plan, { deck: { characters: [SELF_CHAR], cards: [COMBAT_FOOD] } })).toEqual([])
  })

  it("其它形态不受影响：无 card_def_id / 字符串 target / 非 playCard", () => {
    const noCard = cleanPlan()
    noCard.rules = [{ priority: 1, when: [], then: { action_case: "playCard", target: SELF_CHAR }, reason: "t" }]
    expect(validateGamePlan(noCard, foodCtx([])).issues.some((i) => i.message.includes("per-target candidates"))).toBe(false)
    // 字符串 target（opponent.active / benched）不在这条腿的判据内
    expect(targetIssues(planWithFood(COMBAT_FOOD, "opponent.active"), foodCtx([COMBAT_FOOD]))).toEqual([])
    // useSkill / switchActive 不受本条影响（本就按角色 defId 校核）
    const useSkillPlan = cleanPlan()
    useSkillPlan.rules = [{ priority: 1, when: [], then: { action_case: "useSkill", target: SELF_CHAR }, reason: "t" }]
    expect(validateGamePlan(useSkillPlan, foodCtx([])).issues.some((i) => i.message.includes("per-target candidates"))).toBe(false)
  })
})
// ── CG-L1-02 / CG-L2-01..04（2026-10-23 校验缺项批）──────────────────────────
//
// 四条判据的**值域与适用性**腿（此前 validate.test.ts 未覆盖）。fixture 一律从
// `F7_F8_DATA` 反查（版本漂移时显式抛错，而不是把卡号写死）：
// ① 支援牌数字 target 的值域 = 被顶替的支援定义编号（不是角色 defId）；
// ② 武器牌的 target 只能落在同武器类型的我方角色上；
// ③ kills / damage_min 只对 useSkill / playCard 有伤害预览的动作成立。
describe("目标值域与动作适用性（支援牌 target / 武器类型 / kills / damage_min）", () => {
  const WEAPON_TYPE_TAGS = ["sword", "claymore", "pole", "bow", "catalyst"] as const

  /** 唯一类型 tag 的武器牌（`.weapon(type)` 的 target getter 只认同类型角色） */
  function findWeaponCard(): { defId: number; type: (typeof WEAPON_TYPE_TAGS)[number] } {
    for (const def of F7_F8_DATA.entities.values()) {
      const tags = def.tags.map((tag) => String(tag).toLowerCase())
      if (!tags.includes("weapon")) continue
      const types = WEAPON_TYPE_TAGS.filter((tag) => tags.includes(tag))
      if (types.length === 1) return { defId: def.id, type: types[0]! }
    }
    throw new Error("test fixture missing: no single-type weapon entity in version data")
  }
  /** 武器类型与给定类型不同的角色（不满足 `.weapon(type)` 的 target getter） */
  function findOtherWeaponCharacter(type: string): number {
    for (const [id, def] of F7_F8_DATA.characters) {
      const tags = def.tags.map((tag) => String(tag).toLowerCase())
      if (tags.some((tag) => (WEAPON_TYPE_TAGS as readonly string[]).includes(tag)) && !tags.includes(type)) return id
    }
    throw new Error(`test fixture missing: no character with a weapon type other than ${type}`)
  }
  /** 两张支援牌（前排 = 打出者，后排 = 被顶替的支援编号） */
  function findTwoSupports(): [number, number] {
    const ids = Array.from(F7_F8_DATA.entities.values()).filter((def) => def.type === "support").map((def) => def.id)
    if (ids.length < 2) throw new Error("test fixture missing: fewer than two support entities in version data")
    return [ids[0]!, ids[1]!]
  }

  const planFor = (then: Record<string, unknown>): GamePlanV1 => ({
    version: "GamePlanV1",
    planId: "p",
    parentPlanId: null,
    createdAt: "2026-10-23T00:00:00.000Z",
    author: "test",
    context: { deckCode: "code", opponent: { kind: "mirror" }, gameVersion: CURRENT_VERSION },
    predictions: { winRateEstimate: 0.5, expectedRounds: 5, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [],
    rules: [{ priority: 1, when: [], then: then as unknown as GamePlanV1["rules"][number]["then"], reason: "t" }],
    fallback: { policy: "conservative" },
  })
  const ctxOf = (characters: number[], cards: number[]) => ({ deck: { characters, cards }, data: F7_F8_DATA })
  const issueAt = (then: Record<string, unknown>, ctx: ReturnType<typeof ctxOf>, key: string) =>
    validateGamePlan(planFor(then), ctx).issues.find((i) => i.path === `rules[0].then.${key}`)

  it("支援牌的数字 target = 被顶替的支援编号；写成角色 / 未定义编号各报一条", () => {
    const weapon = findWeaponCard()
    const [played, replaced] = findTwoSupports()
    const ctx = ctxOf([findOtherWeaponCharacter(weapon.type)], [played])
    expect(issueAt({ action_case: "playCard", card_def_id: played, target: replaced }, ctx, "target")).toBeUndefined()
    expect(issueAt({ action_case: "playCard", card_def_id: played, target: findOtherWeaponCharacter(weapon.type) }, ctx, "target")?.message)
      .toContain("is a support card, so then.target must be the support being replaced")
    expect(issueAt({ action_case: "playCard", card_def_id: played, target: 999999 }, ctx, "target")?.message)
      .toContain("not a defined support card")
  })

  it("武器牌的 target 必须是同武器类型的我方角色", () => {
    const weapon = findWeaponCard()
    const other = findOtherWeaponCharacter(weapon.type)
    const hit = issueAt({ action_case: "playCard", card_def_id: weapon.defId, target: other }, ctxOf([other], [weapon.defId]), "target")
    expect(hit?.message).toContain(`is a ${weapon.type} weapon, so its playCard candidates`)
    // 目标不在这副牌里时交给"角色在不在牌表"的既有腿，本条不重复报
    const outOfDeck = issueAt({ action_case: "playCard", card_def_id: weapon.defId, target: other }, ctxOf([], [weapon.defId]), "target")
    expect(outOfDeck?.message ?? "").not.toContain("weapon, so its playCard candidates")
  })

  it("kills / damage_min 只对 useSkill / playCard 成立（无伤害预览的动作恒假）", () => {
    const character = findOtherWeaponCharacter(findWeaponCard().type)
    const ctx = ctxOf([character], [])
    expect(issueAt({ action_case: "declareEnd", kills: true }, ctx, "kills")?.message).toContain("kills only applies to useSkill / playCard")
    expect(issueAt({ action_case: "elementalTuning", damage_min: 2 }, ctx, "damage_min")?.message)
      .toContain("damage_min only applies to useSkill / playCard")
    // 合法动作不报（两个键只在非伤害动作上才有本条）
    expect(issueAt({ action_case: "declareEnd" }, ctx, "kills")).toBeUndefined()
  })
})

// ── P1-4：可选 roles 职责段（schema + planId 版本门控）─────────────────────

describe("P1-4 roles：结构/域校验与 planId 口径", () => {
  const CTX = { deck: { characters: [1104, 1507], cards: [311303] } }

  /** 一份带 roles 键的计划；`roles === undefined` 时**不写该键**（旧计划形态） */
  const rolesPlan = (roles: unknown): GamePlanV1 => {
    const plan = basePlan()
    plan.context = { deckCode: "code", opponent: { kind: "mirror" } }
    plan.opening.chooseActive = [{ characterDefId: 1104, reason: "open" }]
    plan.rules = [
      { priority: 1, when: [], then: { action_case: "playCard", card_def_id: 311303, target: 1507 }, reason: "weapon" },
      { priority: 2, when: [], then: { action_case: "switchActive", target: 1507 }, reason: "switch" },
      { priority: 3, when: [], then: { action_case: "useSkill", skill_type: "elemental_skill" }, reason: "skill" },
    ]
    if (roles !== undefined) (plan as unknown as Record<string, unknown>).roles = roles
    return plan
  }

  const validRoles = {
    opening: 1104,
    carry: [1507, 1104],
    equipment: [{ cardDefId: 311303, target: 1507 }],
    switchTriggers: [{ to: 1507, when: [{ field: "self.active.hp", op: "<=", value: 5 }], reason: "low hp" }],
    skillChain: [{ round: 2, characterDefId: 1104, skillType: "elemental_skill", reason: "chain" }],
  }

  const issuePaths = (roles: unknown): string[] => validateGamePlan(rolesPlan(roles), CTX).issues.map((i) => i.path)

  it("合法 roles 段通过校验（opening / carry / equipment / switchTriggers / skillChain 全给）", () => {
    const r = validateGamePlan(rolesPlan(validRoles), CTX)
    expect(r.issues).toEqual([])
    expect(r.ok).toBe(true)
  })

  it("旧计划无 roles 键：整段跳过、planId 不变；新段进入 computePlanId", () => {
    const without = rolesPlan(undefined)
    const withRoles = rolesPlan(validRoles)
    expect(computePlanId(withRoles)).not.toBe(computePlanId(without))
    // 删回 roles 后与旧计划同 id（roles 是普通内容键，不是被剔除的元数据）
    const stripped = structuredClone(withRoles) as unknown as Record<string, unknown>
    delete stripped.roles
    expect(computePlanId(stripped as unknown as GamePlanV1)).toBe(computePlanId(without))
    // 旧形态（无 roles）不因新校验产生任何 issue
    expect(validateGamePlan(without, CTX).issues).toEqual([])
  })

  it("unknown roles key / 空 roles 段被拒", () => {
    expect(issuePaths({ ...validRoles, tempo: 1 })).toContain("roles.tempo")
    expect(issuePaths({})).toContain("roles")
  })

  it("carry：非空、在牌组内、去重；opening 必须在牌组内", () => {
    expect(issuePaths({ carry: [] })).toContain("roles.carry")
    expect(issuePaths({ carry: [9999] })).toContain("roles.carry[0]")
    expect(issuePaths({ carry: [1507, 1507] })).toContain("roles.carry[1]")
    expect(issuePaths({ opening: 9999 })).toContain("roles.opening")
  })

  it("equipment：必须声明 carry、卡/目标在牌组内、目标属于 carry、条目去重", () => {
    expect(issuePaths({ equipment: [{ cardDefId: 311303, target: 1507 }] })).toContain("roles.equipment")
    expect(issuePaths({ carry: [1507], equipment: [{ cardDefId: 999999, target: 1507 }] })).toContain("roles.equipment[0].cardDefId")
    expect(issuePaths({ carry: [1507], equipment: [{ cardDefId: 311303, target: 9999 }] })).toContain("roles.equipment[0].target")
    // 目标不在 carry（合法角色、合法卡）：declaration 内部矛盾
    expect(issuePaths({ carry: [1104], equipment: [{ cardDefId: 311303, target: 1507 }] })).toContain("roles.equipment[0].target")
    expect(issuePaths({ carry: [1507], equipment: [
      { cardDefId: 311303, target: 1507 },
      { cardDefId: 311303, target: 1507 },
    ] })).toContain("roles.equipment[1]")
  })

  it("switchTriggers：目标在牌组内、reason 必填、when 走同一封闭字段集", () => {
    expect(issuePaths({ switchTriggers: [{ to: 9999, reason: "x" }] })).toContain("roles.switchTriggers[0].to")
    expect(issuePaths({ switchTriggers: [{ to: 1507 }] })).toContain("roles.switchTriggers[0].reason")
    expect(issuePaths({ switchTriggers: [{ to: 1507, when: [{ field: "invented.field", op: "==", value: 1 }], reason: "x" }] }))
      .toContain("roles.switchTriggers[0].when[0].field")
  })

  it("skillChain：round 正整数、角色在牌组内、技能至少给一个、skillType 闭集", () => {
    expect(issuePaths({ skillChain: [] })).toContain("roles.skillChain")
    expect(issuePaths({ skillChain: [{ round: 0, characterDefId: 1104, skillType: "burst", reason: "x" }] })).toContain("roles.skillChain[0].round")
    expect(issuePaths({ skillChain: [{ round: 2, characterDefId: 9999, skillType: "burst", reason: "x" }] })).toContain("roles.skillChain[0].characterDefId")
    expect(issuePaths({ skillChain: [{ round: 2, characterDefId: 1104, reason: "x" }] })).toContain("roles.skillChain[0]")
    expect(issuePaths({ skillChain: [{ round: 2, characterDefId: 1104, skillType: "ultimate", reason: "x" }] })).toContain("roles.skillChain[0].skillType")
  })

  it("normalize：roles 里的字符串化 id/round 归一回数字（与既有数值字段同通道）", () => {
    const raw = rolesPlan({
      opening: "1104",
      carry: ["1507"],
      equipment: [{ cardDefId: "311303", target: "1507" }],
      switchTriggers: [{ to: "1507", when: [{ field: "self.active.hp", op: "<=", value: "5" }], reason: "x" }],
      skillChain: [{ round: "2", characterDefId: "1104", skillType: "elemental_skill", reason: "x" }],
    })
    const out = normalizePlanNumericFields(raw)
    expect(out.roles?.opening).toBe(1104)
    expect(out.roles?.carry).toEqual([1507])
    expect(out.roles?.equipment?.[0]).toEqual({ cardDefId: 311303, target: 1507 })
    expect(out.roles?.switchTriggers?.[0]?.to).toBe(1507)
    const when = out.roles?.switchTriggers?.[0]?.when?.[0]
    expect(when !== undefined && "value" in when ? when.value : undefined).toBe(5)
    expect(out.roles?.skillChain?.[0]?.round).toBe(2)
  })

  it("skillType-only：声明角色必须确有该类型可执行技能（A 无 burst ⇒ 拒绝）", () => {
    const FAKE_A = 1999
    const NORMAL_SKILL = 199901
    const fakeData = {
      characters: new Map([[FAKE_A, { skills: [{ id: NORMAL_SKILL, type: "skill", skillType: "normal", initiativeSkillConfig: {} }] }]]),
      entities: new Map(),
      attachments: new Map(),
    } as unknown as GameData
    const withSkillChain = (step: unknown): GamePlanV1 => {
      const p = basePlan()
      p.context = { deckCode: "code", opponent: { kind: "mirror" } }
      p.opening = { chooseActive: [], mulligan: [], reroll: [] }
      p.rules = [{ priority: 1, then: { action_case: "declareEnd" }, reason: "end" }]
      ;(p as unknown as Record<string, unknown>).roles = { skillChain: [step] }
      return p
    }
    const ctx = { deck: { characters: [FAKE_A], cards: [] }, data: fakeData }
    // A 只有 normal，没有 burst：skillType-only 的 burst 链步必须被拒
    const noBurst = withSkillChain({ round: 2, characterDefId: FAKE_A, skillType: "burst", reason: "A burst" })
    expect(validateGamePlan(noBurst, ctx).issues.map((i) => i.path)).toContain("roles.skillChain[0].skillType")
    // skillDefId + skillType 同时给：实际 normal 技能不能冒充 burst
    const mismatched = withSkillChain({ round: 2, characterDefId: FAKE_A, skillDefId: NORMAL_SKILL, skillType: "burst", reason: "A burst" })
    expect(validateGamePlan(mismatched, ctx).issues.map((i) => i.path)).toContain("roles.skillChain[0].skillType")
  })

  it("validates insertBefore format (strictRaw accepted, invalid rejected, unknown_deck warns)", () => {
    const validRule = {
      priority: 1,
      insertBefore: "global:29",
      when: [],
      then: { action_case: "switchActive" as const, target: 1605 },
      reason: "t",
    }
    const single = basePlan()
    single.context = { deckCode: "code", opponent: { kind: "known_deck", deckCode: "opp" } }
    single.rules = [validRule]
    const deck = { characters: [1605], cards: [] }
    const okRes = validateGamePlan(single, { deck, opponentDeck: deck }, { strictRaw: true })
    expect(okRes.issues).toEqual([])
    expect(okRes.warnings.some((w) => w.path.includes("insertBefore"))).toBe(false)

    const bad = basePlan()
    bad.rules = [{ ...validRule, insertBefore: "invalid:anchor" }]
    const badRes = validateGamePlan(bad, { deck })
    expect(badRes.ok).toBe(false)
    expect(badRes.issues.some((i) => i.path === "rules[0].insertBefore")).toBe(true)

    const general = basePlan()
    general.context = { deckCode: "code", opponent: { kind: "unknown_deck" } }
    general.rules = [{ ...validRule, insertBefore: "global:5" }]
    const warnRes = validateGamePlan(general, { deck })
    expect(warnRes.ok).toBe(true)
    expect(warnRes.warnings.some((w) => w.path === "rules[0].insertBefore")).toBe(true)

    const v2Floor = {
      ...single,
      version: "GamePlanV2" as const,
      rules: [{ ...validRule, insertBefore: "intent:setup_oz:5" }],
      intents: [],
    }
    const v2FloorRes = validateGamePlan(v2Floor as unknown as GamePlanV1, { deck, opponentDeck: deck }, { strictRaw: true })
    expect(v2FloorRes.issues).toEqual([])

    const v2IntentLocal = {
      ...single,
      version: "GamePlanV2" as const,
      rules: [],
      intents: [{
        id: "setup_oz",
        entry_when: [],
        entry_priority: 1,
        rules: [{ ...validRule, insertBefore: "global:5" }],
        edges: [],
      }],
    }
    const v2LocalRes = validateGamePlan(v2IntentLocal as unknown as GamePlanV1, { deck, opponentDeck: deck }, { strictRaw: true })
    expect(v2LocalRes.ok).toBe(false)
    expect(v2LocalRes.issues.some((i) => i.path === "intents[0].rules[0].insertBefore")).toBe(true)
  })
})

// ── 方向五：cand.exists.* 的形状与定义 ID 校验 ─────────────────────────
describe("cand.exists.* 校验（形状 + 定义 ID 存在性）", () => {
  const planWith = (field: string) => probePlan([{ field, op: "==", value: true }])
  const dataSkill = (F7_F8_DATA.characters.get(F7_CHARACTER) as unknown as { skills: Array<{ id: number }> }).skills[0]!.id
  const dataChar = F7_CHARACTER

  it("合法定义 ID 在七形态下通过（kills/killsActive 同源）", () => {
    const fields = [
      `cand.exists.skill.${dataSkill}`,
      `cand.exists.skill.${dataSkill}.kills`,
      `cand.exists.skill.${dataSkill}.killsActive`,
      `cand.exists.card.${F7_CARD.id}`,
      `cand.exists.switch.${dataChar}`,
      "cand.exists.anyKills",
      "cand.exists.anyKillsActive",
    ]
    for (const field of fields) expect([field, validateGamePlan(planWith(field), F7_CTX).issues]).toEqual([field, []])
  })

  it("幻觉技能/卡牌/角色 ID 在注入 gameData 时按定义词表拒收", () => {
    expect(validateGamePlan(planWith("cand.exists.skill.999999"), F7_CTX).ok).toBe(false)
    expect(validateGamePlan(planWith("cand.exists.skill.999999"), F7_CTX).issues[0]!.message).toContain("skill 999999 is not a playable skill definition")
    expect(validateGamePlan(planWith("cand.exists.card.999999"), F7_CTX).ok).toBe(false)
    expect(validateGamePlan(planWith("cand.exists.card.999999"), F7_CTX).issues[0]!.message).toContain("card 999999 is not a card definition")
    expect(validateGamePlan(planWith("cand.exists.switch.999999"), F7_CTX).ok).toBe(false)
    expect(validateGamePlan(planWith("cand.exists.switch.999999"), F7_CTX).issues[0]!.message).toContain("character 999999 is not a character definition")
  })

  it("无 gameData（F7_CTX_NO_DATA）时不做定义 ID 校验（宁漏不误判）", () => {
    expect(validateGamePlan(planWith("cand.exists.skill.999999"), F7_CTX_NO_DATA).ok).toBe(true)
    expect(validateGamePlan(planWith("cand.exists.card.999999"), F7_CTX_NO_DATA).ok).toBe(true)
    expect(validateGamePlan(planWith("cand.exists.switch.999999"), F7_CTX_NO_DATA).ok).toBe(true)
  })

  it("非法形态按 unknown field 拒收", () => {
    for (const bad of ["cand.exists.skill", "cand.exists.skill.abc", "cand.exists.other.1"]) {
      const r = validateGamePlan(planWith(bad), F7_CTX)
      expect(r.ok).toBe(false)
      expect(r.issues.some((i) => i.message.includes("unknown field"))).toBe(true)
    }
  })
})

describe("validateGamePlan thenFallbacks（方向一：规则内动作备选链）", () => {
  const CTX = { deck: { characters: [1703], cards: [322008] } }
  const withFallbacks = (fallbacks: unknown): GamePlanV1 => {
    const plan = basePlan()
    plan.context = { deckCode: "code", opponent: { kind: "mirror" } }
    plan.rules = [{
      priority: 1,
      when: [],
      then: { action_case: "declareEnd" },
      ...(fallbacks !== undefined ? { thenFallbacks: fallbacks as GamePlanV1["rules"][number]["thenFallbacks"] } : {}),
      reason: "base rule",
    }]
    return plan
  }
  const fallbackIssues = (plan: GamePlanV1, opts?: { strictRaw?: boolean; sequenceFields?: boolean }) =>
    validateGamePlan(plan, CTX, opts).issues.filter((issue) => issue.path.includes("thenFallbacks"))

  it("合法 1..4 项通过（含严格模式）；缺省不改变旧计划校验", () => {
    const valid = withFallbacks([
      { then: { action_case: "useSkill", skill_def_id: 17032 }, sets: ["a"], setsTurn: ["b"], reason: "fb" },
      { then: { action_case: "playCard", card_def_id: 322008 } },
    ])
    expect(fallbackIssues(valid)).toEqual([])
    expect(validateGamePlan(valid, CTX).ok).toBe(true)
    expect(validateGamePlan(valid, CTX, { strictRaw: true }).issues.filter((i) => i.path.includes("thenFallbacks"))).toEqual([])
    expect(fallbackIssues(withFallbacks(undefined))).toEqual([])
    const four = withFallbacks(Array.from({ length: 4 }, () => ({ then: { action_case: "declareEnd" } })))
    expect(fallbackIssues(four)).toEqual([])
  })

  it("非数组 / 空数组 / 超过 4 项被拒", () => {
    expect(fallbackIssues(withFallbacks("bad")).some((i) => i.message.includes("must be an array"))).toBe(true)
    expect(fallbackIssues(withFallbacks([])).some((i) => i.message.includes("non-empty array"))).toBe(true)
    const five = withFallbacks(Array.from({ length: 5 }, () => ({ then: { action_case: "declareEnd" } })))
    expect(fallbackIssues(five).some((i) => i.message.includes("1..4"))).toBe(true)
  })

  it("逐项复用 validateThenSpec 与旗标校验，并拒收未知键", () => {
    const missingThen = fallbackIssues(withFallbacks([{ sets: ["a"] }]))
    expect(missingThen.some((i) => i.path === "rules[0].thenFallbacks[0].then" && i.message.includes("then is required"))).toBe(true)
    const badAction = fallbackIssues(withFallbacks([{ then: { action_case: "nope" } }]))
    expect(badAction.some((i) => i.path === "rules[0].thenFallbacks[0].then.action_case")).toBe(true)
    const badFlag = fallbackIssues(withFallbacks([{ then: { action_case: "declareEnd" }, sets: ["1bad"] }]))
    expect(badFlag.some((i) => i.path === "rules[0].thenFallbacks[0].sets[0]")).toBe(true)
    const unknownKey = fallbackIssues(withFallbacks([{ then: { action_case: "declareEnd" }, extra: 1 }]))
    expect(unknownKey.some((i) => i.path === "rules[0].thenFallbacks[0].extra" && i.message.includes("unknown key"))).toBe(true)
    const offFlags = validateGamePlan(
      withFallbacks([{ then: { action_case: "declareEnd" }, setsTurn: ["t"] }]),
      CTX,
      { sequenceFields: false },
    ).issues.filter((issue) => issue.path.includes("thenFallbacks") && issue.message.includes("sequence fields are off"))
    expect(offFlags.some((i) => i.path === "rules[0].thenFallbacks[0].setsTurn")).toBe(true)
  })

  it("normalize 规范化备选 then 的数字字段；thenFallbacks 进入 computePlanId", () => {
    const plan = withFallbacks([{
      then: { action_case: "playCard", card_def_id: "322008", target: "1703" },
    }])
    const normalized = normalizePlanNumericFields(plan)
    expect(normalized.rules[0].thenFallbacks?.[0]?.then.card_def_id).toBe(322008)
    expect(normalized.rules[0].thenFallbacks?.[0]?.then.target).toBe(1703)
    expect(computePlanId(normalized)).not.toBe(computePlanId(withFallbacks(undefined)))
  })
})
