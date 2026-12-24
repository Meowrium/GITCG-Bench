// Copyright (C) 2026 Piovium Labs
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as
// published by the Free Software Foundation, either version 3 of the
// License, or (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program. If not, see <http://www.gnu.org/licenses/>.

/**
 * plan-patch 测试：ops 解析（封闭键集合/未知 op 拒绝）、服务端合并
 * （revise/remove/add 定位/set_fallback）、ruleRef 封闭集、上下文不可变。
 */

import { describe, expect, it } from "vitest"
import { existsSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { join } from "node:path"
import { parsePlanPatchCommand, parsePlanPatchAtomicSet, applyPlanPatch, atomicSetCommitOf, atomicPatchSetIdOf, patchOpsSha256Of, isSyntheticPatchRef, patchAnchorIndexOf, MAX_ATOMIC_SET_OPS, type PatchRuleChild } from "./plan-patch.js"
import { computePlanId, normalizePlanNumericFields, validateGamePlan } from "./validate.js"
import { evaluateMeshClaims, resultReadingOfPaired } from "./mesh-claims.js"
import { createReplayReport, recordPatchReplay, recordResultClaims } from "./cli/replay-report.js"
import type { GamePlanV1 } from "./game-plan-v1.js"

function basePlan(): GamePlanV1 {
  return {
    version: "GamePlanV1",
    planId: "aaaaaaaaaaaa",
    parentPlanId: null,
    createdAt: "2026-08-30T00:00:00Z",
    author: "test",
    context: { deckCode: "ABC", opponent: { kind: "mirror" } },
    predictions: { winRateEstimate: 0.5, expectedRounds: 7, confidence: 0.5, keyThreats: [] },
    opening: { chooseActive: [], mulligan: [], reroll: [] },
    phases: [
      {
        phaseId: "burst",
        when: [{ field: "self.active.energy", op: ">=", value: 3 }],
        rules: [{ priority: 10, when: [{ field: "dice.geo", op: ">=", value: 3 }], then: { action_case: "useSkill", skill_type: "burst" }, reason: "爆发" }],
      },
    ],
    rules: [
      { priority: 5, when: [{ field: "self.active.element", op: "==", value: "geo" }], then: { action_case: "elementalTuning" }, reason: "调岩" },
      { priority: 20, then: { action_case: "useSkill", skill_type: "normal_attack", target: "opponent.active" }, reason: "普攻兜底" },
    ],
    fallback: { policy: "conservative" },
  }
}

describe("parsePlanPatchCommand", () => {
  it("合法命令通过且 ops 数量上限生效", () => {
    const ok = parsePlanPatchCommand({ ops: [{ op: "remove", ruleRef: "global:5", reason: "死规则" }] })
    expect(ok.ok).toBe(true)
    const tooMany = parsePlanPatchCommand(
      { ops: Array.from({ length: 9 }, (_, i) => ({ op: "remove", ruleRef: `global:${i === 0 ? 5 : 20}`, reason: "r" })) },
      { maxOps: 8 },
    )
    // 9 个 op 里 8 个指向同一不存在的规则……上限检查先于封闭集
    expect(tooMany.ok).toBe(false)
    if (!tooMany.ok) expect(tooMany.errors[0]).toContain("at most 8")
  })

  it("未知 op 类型 / 未知键 / 缺 reason 拒绝", () => {
    const cases: unknown[] = [
      { ops: [{ op: "reorder", ruleRef: "global:5" }] },
      { ops: [{ op: "remove", ruleRef: "global:5", reason: "r", context: { deckCode: "HACK" } }] },
      { ops: [{ op: "remove", ruleRef: "global:5" }] },
      { ops: "not-array" },
      { ops: [{ op: "remove", ruleRef: "global:5", reason: "r" }], predictionPostmortem: "x", bogus: 1 },
    ]
    for (const c of cases) {
      const r = parsePlanPatchCommand(c)
      expect(r.ok).toBe(false)
    }
  })

  it("add 缺 then / position 非法引用 / set_fallback 非法 policy 拒绝", () => {
    expect(parsePlanPatchCommand({ ops: [{ op: "add", reason: "r" }] }).ok).toBe(false)
    expect(parsePlanPatchCommand({ ops: [{ op: "add", then: { action_case: "declareEnd" }, position: { before: "bogus" }, reason: "r" }] }).ok).toBe(false)
    expect(parsePlanPatchCommand({ ops: [{ op: "set_fallback", policy: "aggressive", reason: "r" }] }).ok).toBe(false)
  })
})

describe("applyPlanPatch", () => {
  it("revise：改 when/then、保留 priority；缺省字段沿用原值", () => {
    const plan = basePlan()
    const r = applyPlanPatch(plan, {
      ops: [{ op: "revise", ruleRef: "global:5", when: [{ field: "dice.geo+omni", op: ">=", value: 1 }], reason: "补万能骰支付" }],
    })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const rule = r.plan.rules.find((x) => x.priority === 5)!
    expect(rule.when).toEqual([{ field: "dice.geo+omni", op: ">=", value: 1 }])
    expect(rule.then).toEqual({ action_case: "elementalTuning" })
    expect(rule.reason).toBe("补万能骰支付")
    // 原计划不被修改（服务端合并的不可变性）
    expect(plan.rules.find((x) => x.priority === 5)!.when).toEqual([{ field: "self.active.element", op: "==", value: "geo" }])
    expect(r.verdicts[0]).toMatchObject({ ruleRef: "global:5", verdict: "revise", source: "patch" })
  })

  it("remove：全局与阶段规则", () => {
    const plan = basePlan()
    const r = applyPlanPatch(plan, {
      ops: [
        { op: "remove", ruleRef: "global:20", reason: "普攻兜底黑洞" },
        { op: "remove", ruleRef: "phase:burst:10", reason: "死爆发" },
      ],
    })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.plan.rules).toHaveLength(1)
    expect(r.plan.phases[0].rules).toHaveLength(0)
    expect(r.verdicts.map((v) => v.verdict)).toEqual(["remove", "remove"])
  })

  it("add：位置语义（end/start/before/after 半分插入，不重排既有规则）", () => {
    const plan = basePlan()
    const r = applyPlanPatch(plan, {
      ops: [
        { op: "add", position: { before: "global:20" }, when: [{ field: "opponent.active.hp", op: "<=", value: 5 }], then: { action_case: "useSkill", skill_type: "elemental_skill" }, reason: "收头" },
        { op: "add", position: { after: "global:5" }, then: { action_case: "playCard", card_def_id: 312010 }, reason: "装备" },
        { op: "add", scope: "burst", position: "start", then: { action_case: "useSkill", skill_type: "burst" }, reason: "阶段爆发" },
      ],
    })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const pris = r.plan.rules.map((x) => x.priority).sort((a, b) => a - b)
    // before global:20 → (5+20)/2=12.5；after global:5 → next 已是 12.5 → (5+12.5)/2=8.75；phase start → 9
    expect(pris).toEqual([5, 8.75, 12.5, 20])
    // phase start 插入 → priority 9（原 10 的规则保留，数组顺序不重排）
    expect(r.plan.phases[0].rules.map((x) => x.priority).sort((a, b) => a - b)).toEqual([9, 10])
    // 合成 verdicts 的 add ref
    expect(r.verdicts.every((v) => isSyntheticPatchRef(v.ruleRef) || v.ruleRef.startsWith("add:"))).toBe(true)
  })

  it("set_fallback 与 predictions/postmortem 透传", () => {
    const plan = basePlan()
    const r = applyPlanPatch(plan, { ops: [{ op: "set_fallback", policy: "baseline", reason: "兜底可执行动作" }] })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.plan.fallback.policy).toBe("baseline")
  })

  it("封闭集合：不存在的 ruleRef / 重复操作 / 未知 phase → 整批拒绝且不部分应用", () => {
    const plan = basePlan()
    const r = applyPlanPatch(plan, {
      ops: [
        { op: "remove", ruleRef: "global:20", reason: "ok" },
        { op: "revise", ruleRef: "global:77", when: [], reason: "不存在" },
      ],
    })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.errors.join("\n")).toContain("global:77")
    // 原计划完全未被触碰
    expect(plan.rules).toHaveLength(2)
    expect(plan.phases[0].rules).toHaveLength(1)

    const dup = applyPlanPatch(plan, {
      ops: [
        { op: "remove", ruleRef: "global:5", reason: "a" },
        { op: "revise", ruleRef: "global:5", when: [], reason: "b" },
      ],
    })
    expect(dup.ok).toBe(false)

    const badScope = applyPlanPatch(plan, { ops: [{ op: "add", scope: "nope", then: { action_case: "declareEnd" }, reason: "r" }] })
    expect(badScope.ok).toBe(false)
  })

  it("顺序语义：后面的 op 看到前面 op 的结果；revise 已被删除的规则报错", () => {
    const plan = basePlan()
    const r = applyPlanPatch(plan, {
      ops: [
        { op: "remove", ruleRef: "global:5", reason: "先删" },
        { op: "add", position: { after: "global:20" }, then: { action_case: "declareEnd" }, reason: "在 20 后加" },
      ],
    })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.plan.rules.map((x) => x.priority)).toEqual([20, 21])
  })
})

describe("applyPlanPatch 层协议（Phase 3a，G5-3）", () => {
  /** portfolio 最小目标（ResolvedPortfolio 结构兼容）：general + 一个 single */
  function portfolioTarget(): { general: GamePlanV1; singles: Array<{ label: string; plan: GamePlanV1 }> } {
    const general = basePlan()
    general.planId = "ge0000000001"
    general.context = { deckCode: "ABC", opponent: { kind: "unknown_deck" } }
    const single = basePlan()
    single.planId = "si0000000001"
    single.context = { deckCode: "ABC", opponent: { kind: "known_deck", deckCode: "DEF" } }
    single.rules = single.rules.filter((r) => r.priority !== 20) // 移除普攻兜底，留 global:5
    return { general, singles: [{ label: "hongniu", plan: single }] }
  }

  it("单树目标：带层前缀 ruleRef / layer 键一律拒绝（旧合法输入零行为变化）", () => {
    const plan = basePlan()
    const prefixed = applyPlanPatch(plan, {
      ops: [{ op: "remove", ruleRef: "general:global:5", reason: "r" }],
    })
    expect(prefixed.ok).toBe(false)
    if (prefixed.ok) return
    expect(prefixed.errors.join("\n")).toContain("does not accept a layer-prefixed ruleRef")

    const layerKey = applyPlanPatch(plan, {
      ops: [{ op: "add", layer: "general", then: { action_case: "declareEnd" }, reason: "r" }],
    })
    expect(layerKey.ok).toBe(false)
    if (layerKey.ok) return
    expect(layerKey.errors.join("\n")).toContain("does not accept the layer key")
  })

  it("portfolio 目标：revise/remove 必须带层前缀；层内封闭集合按层展开", () => {
    const { general, singles } = portfolioTarget()
    // 无前缀 → 报错
    const bare = applyPlanPatch({ general, singles }, {
      ops: [{ op: "remove", ruleRef: "global:5", reason: "r" }],
    })
    expect(bare.ok).toBe(false)
    if (bare.ok) return
    expect(bare.errors.join("\n")).toContain("must carry a layer prefix")

    // 带层前缀但键在该层不存在 → 报错（层内封闭集合）
    const missing = applyPlanPatch({ general, singles }, {
      ops: [{ op: "remove", ruleRef: "general:global:77", reason: "r" }],
    })
    expect(missing.ok).toBe(false)
    if (missing.ok) return
    expect(missing.errors.join("\n")).toContain("general:global:77")

    // 单树独有的 global:20 不存在于 single 层（single 已过滤掉）→ 报错
    const cross = applyPlanPatch({ general, singles }, {
      ops: [{ op: "remove", ruleRef: "single:hongniu:global:20", reason: "r" }],
    })
    expect(cross.ok).toBe(false)

    // 合法：revise general 层 + remove single 层，verdicts 带层前缀
    const ok = applyPlanPatch({ general, singles }, {
      ops: [
        { op: "revise", ruleRef: "general:global:5", when: [{ field: "dice.geo+omni", op: ">=", value: 1 }], reason: "general 补万能骰" },
        { op: "remove", ruleRef: "single:hongniu:global:5", reason: "single 死规则" },
      ],
    })
    expect(ok.ok).toBe(true)
    if (!ok.ok) return
    expect(ok.portfolio.general.rules.find((r) => r.priority === 5)!.when).toEqual([{ field: "dice.geo+omni", op: ">=", value: 1 }])
    expect(ok.portfolio.singles[0].plan.rules).toHaveLength(0)
    expect(ok.verdicts.map((v) => v.ruleRef)).toEqual(["general:global:5", "single:hongniu:global:5"])
    // 原目标不被修改
    expect(general.rules.find((r) => r.priority === 5)!.when).toEqual([{ field: "self.active.element", op: "==", value: "geo" }])
    expect(singles[0].plan.rules).toHaveLength(1)
  })

  it("portfolio 目标：add / set_fallback 必须带 layer 键；层定位先于 scope/position", () => {
    const { general, singles } = portfolioTarget()
    const noLayer = applyPlanPatch({ general, singles }, {
      ops: [{ op: "add", then: { action_case: "declareEnd" }, reason: "r" }],
    })
    expect(noLayer.ok).toBe(false)
    if (noLayer.ok) return
    expect(noLayer.errors.join("\n")).toContain("must provide the layer key")

    // add 到 general 层（position.before 引用 general 层键）；add 到 single 层（scope 用该层 phase）
    const ok = applyPlanPatch({ general, singles }, {
      ops: [
        { op: "add", layer: "general", position: { before: "general:global:20" }, then: { action_case: "useSkill", skill_type: "elemental_skill" }, reason: "general 收头" },
        { op: "add", layer: "single:hongniu", scope: "burst", then: { action_case: "useSkill", skill_type: "burst" }, reason: "single 爆发" },
        { op: "set_fallback", layer: "single:hongniu", policy: "baseline", reason: "single 兜底" },
      ],
    })
    expect(ok.ok).toBe(true)
    if (!ok.ok) return
    // general: before global:20 → (5+20)/2=12.5
    expect(ok.portfolio.general.rules.map((r) => r.priority).sort((a, b) => a - b)).toEqual([5, 12.5, 20])
    // single: phase burst end 插入 → priority 11（原 10 保留）
    expect(ok.portfolio.singles[0].plan.phases[0].rules.map((r) => r.priority).sort((a, b) => a - b)).toEqual([10, 11])
    expect(ok.portfolio.singles[0].plan.fallback.policy).toBe("baseline")
    expect(ok.verdicts.map((v) => v.ruleRef)).toEqual([
      "add:general:global:12.5",
      "add:single:hongniu:burst:11",
      "single:hongniu:fallback",
    ])
    // 合成 ref 全部被白名单识别（add:* 与带层 fallback）
    expect(ok.verdicts.every((v) => isSyntheticPatchRef(v.ruleRef))).toBe(true)
  })

  it("portfolio 目标：层不存在 / add.scope 不是该层 phaseId / position 层不一致 → 报错", () => {
    const { general, singles } = portfolioTarget()
    const badLayer = applyPlanPatch({ general, singles }, {
      ops: [{ op: "add", layer: "single:leihe", then: { action_case: "declareEnd" }, reason: "r" }],
    })
    expect(badLayer.ok).toBe(false)
    if (badLayer.ok) return
    expect(badLayer.errors.join("\n")).toContain("layer does not exist")

    const badScope = applyPlanPatch({ general, singles }, {
      ops: [{ op: "add", layer: "single:hongniu", scope: "nope", then: { action_case: "declareEnd" }, reason: "r" }],
    })
    expect(badScope.ok).toBe(false)

    const badPos = applyPlanPatch({ general, singles }, {
      ops: [{ op: "add", layer: "general", position: { before: "single:hongniu:global:5" }, then: { action_case: "declareEnd" }, reason: "r" }],
    })
    expect(badPos.ok).toBe(false)
    if (badPos.ok) return
    expect(badPos.errors.join("\n")).toContain("the position reference layer does not match add.layer")
  })

  it("portfolio 目标：被触及层只重算 planId、不写谱系；parentPlanId 与未触及层原样", () => {
    const { general, singles } = portfolioTarget()
    const generalOldId = general.planId
    const singleOldId = singles[0].plan.planId
    const singleOldParent = singles[0].plan.parentPlanId
    const ok = applyPlanPatch({ general, singles }, {
      ops: [{ op: "revise", ruleRef: "single:hongniu:global:5", when: [{ field: "round", op: ">=", value: 2 }], reason: "r" }],
    })
    expect(ok.ok).toBe(true)
    if (!ok.ok) return
    // 只有 single 层被触及：只重算 planId；谱系字段由定稿方写，机械合并不写
    // （输入无该键 ⇒ 输出也无）。parentPlanId 原样携带。
    expect(ok.touchedLayers).toEqual(["single:hongniu"])
    expect(ok.portfolio.singles[0].plan.planId).not.toBe(singleOldId)
    expect("derivedFromPlanId" in ok.portfolio.singles[0].plan).toBe(false)
    expect(ok.portfolio.singles[0].plan.parentPlanId).toBe(singleOldParent)
    // 未触及层原样：planId 不变，且不凭空多出谱系键
    expect(ok.portfolio.general.planId).toBe(generalOldId)
    expect("derivedFromPlanId" in ok.portfolio.general).toBe(false)
  })

  it("输入树自带的谱系字段不被合并改写（清理由定稿方负责）", () => {
    const { general, singles } = portfolioTarget()
    singles[0].plan.parentPlanId = "parent000001"
    singles[0].plan.derivedFromPlanId = "working00001"
    const ok = applyPlanPatch({ general, singles }, {
      ops: [{ op: "revise", ruleRef: "single:hongniu:global:5", when: [{ field: "round", op: ">=", value: 3 }], reason: "r" }],
    })
    expect(ok.ok).toBe(true)
    if (!ok.ok) return
    expect(ok.portfolio.singles[0].plan.parentPlanId).toBe("parent000001")
    expect(ok.portfolio.singles[0].plan.derivedFromPlanId).toBe("working00001")
  })
})

describe("N6 unknown-keys 报错：合法键清单 + 旗标写侧专用说明", () => {
  it("revise 只允许 sets/setsTurn=null 清空；revise 非 null 与 add 带 sets/setsTurn 仍走全量 draft/final 指引", () => {
    const r = parsePlanPatchCommand({ ops: [{ op: "revise", ruleRef: "global:5", sets: ["x"], reason: "r" }] })
    expect(r.ok).toBe(false)
    if (r.ok) return
    const text = r.errors.join("\n")
    expect(text).toContain("only null is allowed on revise to clear a dead flag writer")
    expect(text).toContain("full draft/final")

    const r2 = parsePlanPatchCommand({ ops: [{ op: "add", then: { action_case: "declareEnd" }, setsTurn: ["x"], reason: "r" }] })
    expect(r2.ok).toBe(false)
    if (r2.ok) return
    expect(r2.errors.join("\n")).toContain("setsTurn cannot be expressed as a patch op")
  })

  it("其它未知键（如 context）只报合法键清单，不带旗标说明", () => {
    const r = parsePlanPatchCommand({ ops: [{ op: "remove", ruleRef: "global:5", context: { deckCode: "X" }, reason: "r" }] })
    expect(r.ok).toBe(false)
    if (r.ok) return
    const text = r.errors.join("\n")
    expect(text).toContain("allowed keys for remove: op / ruleRef / reason / falsifiableClaim")
    expect(text).not.toContain("cannot be expressed as a patch op")
  })
})

describe("M5 add.position 预检（形状 + scope 一致性）", () => {
  it("position 对象未知键被拒（列出允许键）", () => {
    const r = parsePlanPatchCommand({ ops: [{ op: "add", position: { after: "global:5", note: "hi" }, then: { action_case: "declareEnd" }, reason: "r" }] })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.errors.join("\n")).toContain("ops[0].position has unknown keys: note (allowed: before / after)")
  })

  it("before 与 after 同时给被拒（不再静默取 before）", () => {
    const r = parsePlanPatchCommand({ ops: [{ op: "add", position: { before: "global:5", after: "global:20" }, then: { action_case: "declareEnd" }, reason: "r" }] })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.errors.join("\n")).toContain("must not carry both before and after")
  })

  it("位置引用 scope 与 add.scope 不一致被拒（同时打印两个 scope）；同链引用通过", () => {
    const plan = basePlan()
    // parse 层（原始载荷）就拒
    const parsed = parsePlanPatchCommand({
      ops: [{ op: "add", scope: "global", position: { after: "phase:burst:10" }, then: { action_case: "declareEnd" }, reason: "r" }],
    })
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) expect(parsed.errors.join("\n")).toContain('requested scope "global", reference scope "burst"')

    // apply 层（手写 PlanPatchCommand，绕过 parse）走同一预检
    const crossToPhase = applyPlanPatch(plan, {
      ops: [{ op: "add", scope: "burst", position: { before: "global:5" }, then: { action_case: "declareEnd" }, reason: "r" }],
    })
    expect(crossToPhase.ok).toBe(false)
    if (!crossToPhase.ok) {
      expect(crossToPhase.errors.join("\n")).toContain('requested scope "burst", reference scope "global"')
    }

    // 同链：phase:burst 内 before phase:burst:10 → 9
    const sameChain = applyPlanPatch(plan, {
      ops: [{ op: "add", scope: "burst", position: { before: "phase:burst:10" }, then: { action_case: "declareEnd" }, reason: "r" }],
    })
    expect(sameChain.ok).toBe(true)
    if (!sameChain.ok) return
    expect(sameChain.plan.phases[0].rules.map((r) => r.priority).sort((a, b) => a - b)).toEqual([9, 10])
  })
})

describe("M13 add.scope 形态摩擦（裸 phaseId vs ruleRef 的 `phase:` 前缀）", () => {
  it("scope 写成 `phase:<id>`（照 ruleRef 形态）被拒，报错给裸 phaseId 正例 + 可用 phaseId 闭集", () => {
    const r = applyPlanPatch(basePlan(), {
      ops: [{ op: "add", scope: "phase:burst", then: { action_case: "declareEnd" }, reason: "r" }],
    })
    expect(r.ok).toBe(false)
    if (r.ok) return
    const msg = r.errors.join("\n")
    expect(msg).toContain('add.scope "phase:burst" is not an existing phaseId')
    // 正例（裸 phaseId）+ 前缀归属说明
    expect(msg).toContain('use "burst", not "phase:burst"')
    expect(msg).toContain('the "phase:" prefix belongs to ruleRef, e.g. "phase:burst:20"')
    // 闭集：当前树真实声明的 phaseId（basePlan 只有 burst）
    expect(msg).toContain('available phaseIds: "burst"')
  })

  it("M5 位置报错先落地时也带裸 phaseId 正例（模型第一轮撞的是这条）", () => {
    const r = applyPlanPatch(basePlan(), {
      ops: [{ op: "add", scope: "phase:burst", position: { after: "global:5" }, then: { action_case: "declareEnd" }, reason: "r" }],
    })
    expect(r.ok).toBe(false)
    if (r.ok) return
    const msg = r.errors.join("\n")
    expect(msg).toContain('requested scope "phase:burst", reference scope "global"')
    expect(msg).toContain('add.scope takes the **bare phaseId**: use "burst", not "phase:burst"')
  })

  it("裸 phaseId 形态照常通过（既正确形态零行为变化）", () => {
    const r = applyPlanPatch(basePlan(), {
      ops: [{ op: "add", scope: "burst", then: { action_case: "declareEnd" }, reason: "r" }],
    })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.plan.phases[0].rules.map((x) => x.priority)).toContain(11)
  })

  it("parse 层非字符串/空 scope 的报错同样带裸 phaseId 正例", () => {
    const r = parsePlanPatchCommand({ ops: [{ op: "add", scope: "", then: { action_case: "declareEnd" }, reason: "r" }] })
    expect(r.ok).toBe(false)
    if (r.ok) return
    const msg = r.errors.join("\n")
    expect(msg).toContain('a **bare** phaseId such as "early_game"')
    expect(msg).toContain('the "phase:" prefix belongs to ruleRef: "phase:early_game:20", not to scope')
  })

  it("无 phase 链的树：报错说明只有 global 可用（不报空闭集）", () => {
    const plan = basePlan()
    plan.phases = []
    const r = applyPlanPatch(plan, {
      ops: [{ op: "add", scope: "phase:burst", then: { action_case: "declareEnd" }, reason: "r" }],
    })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.errors.join("\n")).toContain('this tree declares no phase chain, so only scope "global" is available')
  })

  it("portfolio 层：报错带层标签 + 该层可用的 phaseId", () => {
    const general = basePlan()
    general.planId = "ge0000000013"
    general.context = { deckCode: "ABC", opponent: { kind: "unknown_deck" } }
    const single = basePlan()
    single.planId = "si0000000013"
    single.context = { deckCode: "ABC", opponent: { kind: "known_deck", deckCode: "DEF" } }
    single.phases = []
    const r = applyPlanPatch({ general, singles: [{ label: "hongniu", plan: single }] }, {
      ops: [{ op: "add", layer: "single:hongniu", scope: "phase:burst", then: { action_case: "declareEnd" }, reason: "r" }],
    })
    expect(r.ok).toBe(false)
    if (r.ok) return
    const msg = r.errors.join("\n")
    expect(msg).toContain("is not an existing phaseId of layer single:hongniu")
    expect(msg).toContain('this tree declares no phase chain, so only scope "global" is available')
  })
})

describe("N4 ruleRef 闭集按「命令前」的树求 + 报错指引", () => {
  it("同命令内 add 出来的规则无法被后续 op 寻址（报错含「拆成下一条命令」指引）", () => {
    const plan = basePlan()
    const inOneCommand = applyPlanPatch(plan, {
      ops: [
        { op: "add", scope: "global", position: { after: "global:5" }, then: { action_case: "declareEnd" }, reason: "new" },
        { op: "revise", ruleRef: "global:12.5", when: [], reason: "then revise it" },
      ],
    })
    expect(inOneCommand.ok).toBe(false)
    if (!inOneCommand.ok) {
      const text = inOneCommand.errors.join("\n")
      expect(text).toContain("global:12.5 does not exist in the current tree")
      expect(text).toContain("if you added that rule earlier in this same command, submit it as a separate patch command")
    }

    // 跨命令：先 add 再 revise 新规则 → 正常
    const added = applyPlanPatch(plan, {
      ops: [{ op: "add", scope: "global", position: { after: "global:5" }, then: { action_case: "declareEnd" }, reason: "new" }],
    })
    expect(added.ok).toBe(true)
    if (!added.ok) return
    const revised = applyPlanPatch(added.plan, { ops: [{ op: "revise", ruleRef: "global:12.5", when: [], reason: "next command" }] })
    expect(revised.ok).toBe(true)
  })
})

/**
 * opening 解冻（2026-09-21 B 线）：patch 通道可表达开局路线级反事实。
 * 三条验收腿 = ① ops 合并 opening（整节替换 / 清空 / 空节新增，不可变性）；
 * ② 同一份 validateGamePlan 拦截坏 opening（牌表外角色 / 牌表外卡 / 未知骰元素）；
 * ③ 边界与指引（ruleRef opening:0 不是 revise/remove 目标；层纪律）。
 */
describe("revise_opening（patch 协议解冻 opening，2026-09-21 B 线）", () => {
  /** 带一条 opening 三节的计划（basePlan 的 opening 三节全空，不足以验替换） */
  function planWithOpening(): GamePlanV1 {
    const plan = basePlan()
    plan.opening = {
      chooseActive: [{ characterDefId: 1305, reason: "原开局角色" }],
      mulligan: [{ keep: { cardDefId: 312010 }, reason: "原留牌" }],
      reroll: [{ keepElements: ["pyro"], minKeep: 2, reason: "原重掷" }],
    }
    return plan
  }

  it("parse：三节合法 / entries=null 清空 / section 与 entries 形状非法 / layer 非法被拒", () => {
    const ok = parsePlanPatchCommand({
      ops: [{ op: "revise_opening", section: "chooseActive", entries: [{ characterDefId: 1306, reason: "换开局" }], reason: "路线级反事实" }],
    })
    expect(ok.ok).toBe(true)
    if (ok.ok) expect(ok.cmd.ops[0]).toMatchObject({ op: "revise_opening", section: "chooseActive" })

    expect(parsePlanPatchCommand({ ops: [{ op: "revise_opening", section: "chooseActive", entries: null, reason: "清空" }] }).ok).toBe(true)
    expect(parsePlanPatchCommand({ ops: [{ op: "revise_opening", section: "reroll", entries: [], reason: "清空" }] }).ok).toBe(true)

    const bad: Array<[Record<string, unknown>, string]> = [
      [{ op: "revise_opening", section: "opening", entries: [], reason: "r" }, "section is invalid"],
      [{ op: "revise_opening", entries: [], reason: "r" }, "section is invalid"],
      [{ op: "revise_opening", section: "chooseActive", reason: "r" }, "entries is required"],
      [{ op: "revise_opening", section: "chooseActive", entries: "1306", reason: "r" }, "entries is required"],
      [{ op: "revise_opening", section: "chooseActive", entries: [null], reason: "r" }, "entries[0] must be an object"],
      [{ op: "revise_opening", section: "chooseActive", entries: [["1306"]], reason: "r" }, "entries[0] must be an object"],
      [{ op: "revise_opening", section: "chooseActive", entries: [], layer: "single:", reason: "r" }, "layer is invalid"],
      [{ op: "revise_opening", section: "chooseActive", entries: [], reason: "r", opening: {} }, "has unknown keys: opening"],
      [{ op: "revise_opening", section: "chooseActive", entries: [] }, "reason is required"],
    ]
    for (const [op, msg] of bad) {
      const r = parsePlanPatchCommand({ ops: [op] })
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.errors.join("\n")).toContain(msg)
    }
    // 未知键文案列出本 op 的合法键（模型据此自纠）
    const unknownKey = parsePlanPatchCommand({ ops: [{ op: "revise_opening", section: "chooseActive", entries: [], reason: "r", entries_old: [] }] })
    if (!unknownKey.ok) expect(unknownKey.errors.join("\n")).toContain("allowed keys for revise_opening: op / layer / section / entries / reason / falsifiableClaim")
  })

  it("parse：revise/remove 用 opening:0 时给专用指引（不是「ruleRef is invalid」）", () => {
    for (const kind of ["revise", "remove"]) {
      const r = parsePlanPatchCommand({
        ops: kind === "revise"
          ? [{ op: "revise", ruleRef: "opening:0", when: [], reason: "r" }]
          : [{ op: "remove", ruleRef: "opening:0", reason: "r" }],
      })
      expect(r.ok).toBe(false)
      if (r.ok) continue
      const text = r.errors.join("\n")
      expect(text).toContain("addresses the opening section as a whole")
      expect(text).toContain('"op":"revise_opening"')
      expect(text).not.toContain("ruleRef is invalid")
    }
    // 层化形态同样给指引（portfolio 的 opening:0 归因键）
    const layered = parsePlanPatchCommand({ ops: [{ op: "remove", ruleRef: "single:hongniu:opening:0", reason: "r" }] })
    expect(layered.ok).toBe(false)
    if (!layered.ok) expect(layered.errors.join("\n")).toContain("addresses the opening section as a whole")
    // 对照：真正的垃圾 ref 仍是原报错
    const garbage = parsePlanPatchCommand({ ops: [{ op: "remove", ruleRef: "opening", reason: "r" }] })
    if (!garbage.ok) expect(garbage.errors.join("\n")).toContain("ruleRef is invalid")
  })

  it("apply 单树：整节替换 chooseActive，其余两节原样；verdicts 锚 opening:0；原计划不被修改", () => {
    const plan = planWithOpening()
    const r = applyPlanPatch(plan, {
      ops: [{
        op: "revise_opening",
        section: "chooseActive",
        entries: [{ characterDefId: 1306, reason: "换开局角色（路线级反事实）" }],
        reason: "fallback 集中在 1-2 回合：开局角色而非规则映射是缺陷",
      }],
    })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.plan.opening.chooseActive).toEqual([{ characterDefId: 1306, reason: "换开局角色（路线级反事实）" }])
    // 未触及的两节逐字节保持
    expect(r.plan.opening.mulligan).toEqual(plan.opening.mulligan)
    expect(r.plan.opening.reroll).toEqual(plan.opening.reroll)
    expect(r.verdicts).toEqual([
      expect.objectContaining({ ruleRef: "opening:0", verdict: "revise", source: "patch" }),
    ])
    expect(r.verdicts[0].justification).toContain("chooseActive 1 → 1 entry")
    // 不可变性：原计划的 opening 未被触碰，且 op.entries 数组不与产物共享引用
    expect(plan.opening.chooseActive[0].characterDefId).toBe(1305)
    expect(r.plan.opening.chooseActive).not.toBe(r.appliedOps[0].op === "revise_opening" ? r.appliedOps[0].entries : null)
  })

  it("apply 单树：entries=null 清空该节；空节上新增条目（opening 缺条目亦可表达）", () => {
    const plan = planWithOpening()
    const cleared = applyPlanPatch(plan, { ops: [{ op: "revise_opening", section: "reroll", entries: null, reason: "重掷规则无证据支持" }] })
    expect(cleared.ok).toBe(true)
    if (!cleared.ok) return
    expect(cleared.plan.opening.reroll).toEqual([])
    expect(cleared.plan.opening.chooseActive).toHaveLength(1)

    // basePlan 的三节全空：在空节上新增（旧口径下这种树不在 ruleRef 闭集里）
    const empty = basePlan()
    const added = applyPlanPatch(empty, {
      ops: [{ op: "revise_opening", section: "chooseActive", entries: [{ characterDefId: 1305, reason: "补开局" }], reason: "原树无开局规则" }],
    })
    expect(added.ok).toBe(true)
    if (!added.ok) return
    expect(added.plan.opening.chooseActive).toEqual([{ characterDefId: 1305, reason: "补开局" }])
  })

  it("apply 单树：带 layer 键被拒（层语义只存在于 portfolio 目标）", () => {
    const r = applyPlanPatch(planWithOpening(), {
      ops: [{ op: "revise_opening", layer: "general", section: "chooseActive", entries: [], reason: "r" }],
    })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.errors.join("\n")).toContain("does not accept the layer key")
  })

  it("apply：畸形 opening（缺节 / 非数组）整批拒绝、不抛", () => {
    const noOpening = basePlan()
    delete (noOpening as { opening?: unknown }).opening
    const r = applyPlanPatch(noOpening, { ops: [{ op: "revise_opening", section: "chooseActive", entries: [], reason: "r" }] })
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors.join("\n")).toContain("the current tree has no opening section")

    const badSection = basePlan()
    ;(badSection.opening as unknown as Record<string, unknown>).mulligan = "oops"
    const r2 = applyPlanPatch(badSection, { ops: [{ op: "revise_opening", section: "mulligan", entries: [], reason: "r" }] })
    expect(r2.ok).toBe(false)
    if (!r2.ok) expect(r2.errors.join("\n")).toContain('revise_opening.section "mulligan" does not exist')
    // 同命令其它 op 也不部分应用（全或无）
    expect(badSection.opening.mulligan).toBe("oops")
  })

  it("portfolio 目标：必须带 layer 键；verdicts 带层前缀；只有被触及层重算 planId", () => {
    const general = planWithOpening()
    general.planId = "ge0000000001"
    general.context = { deckCode: "ABC", opponent: { kind: "unknown_deck" } }
    const single = planWithOpening()
    single.planId = "si0000000001"
    single.context = { deckCode: "ABC", opponent: { kind: "known_deck", deckCode: "DEF" } }
    const target = { general, singles: [{ label: "hongniu", plan: single }] }

    const noLayer = applyPlanPatch(target, {
      ops: [{ op: "revise_opening", section: "chooseActive", entries: [], reason: "r" }],
    })
    expect(noLayer.ok).toBe(false)
    if (!noLayer.ok) expect(noLayer.errors.join("\n")).toContain("must provide the layer key")

    const badLayer = applyPlanPatch(target, {
      ops: [{ op: "revise_opening", layer: "single:leihe", section: "chooseActive", entries: [], reason: "r" }],
    })
    expect(badLayer.ok).toBe(false)
    if (!badLayer.ok) expect(badLayer.errors.join("\n")).toContain("layer does not exist")

    const ok = applyPlanPatch(target, {
      ops: [{
        op: "revise_opening",
        layer: "single:hongniu",
        section: "chooseActive",
        entries: [{ characterDefId: 1306, reason: "对手专精：换开局角色" }],
        reason: "该对手组 1-2 回合 fallback 集中",
      }],
    })
    expect(ok.ok).toBe(true)
    if (!ok.ok) return
    expect(ok.portfolio.singles[0].plan.opening.chooseActive[0].characterDefId).toBe(1306)
    expect(ok.portfolio.singles[0].plan.planId).not.toBe("si0000000001")
    // 谱系由定稿方写，机械合并不写；输入无该键 ⇒ 输出无。
    expect("derivedFromPlanId" in ok.portfolio.singles[0].plan).toBe(false)
    expect(ok.portfolio.singles[0].plan.parentPlanId).toBe(single.parentPlanId)
    // 未触及的 general 层原样
    expect(ok.portfolio.general.opening.chooseActive[0].characterDefId).toBe(1305)
    expect(ok.portfolio.general.planId).toBe("ge0000000001")
    expect(ok.verdicts.map((v) => v.ruleRef)).toEqual(["single:hongniu:opening:0"])
    expect(isSyntheticPatchRef("single:hongniu:opening:0")).toBe(true)
    expect(isSyntheticPatchRef("opening:0")).toBe(true)
  })

  it("合并结果过同一份 validateGamePlan：坏 opening 被拦（牌表外角色 / 牌表外卡 / 未知骰元素），好 opening 通过", () => {
    const ctx = { deck: { characters: [1305, 1306], cards: [312010] } }
    const plan = planWithOpening()
    // 基线本身在该 ctx 下 opening 三节无 issue（对照腿）
    const baseOpeningIssues = validateGamePlan(plan, ctx).issues.filter((i) => i.path.startsWith("opening"))
    expect(baseOpeningIssues).toEqual([])

    // 合法替换：1306 在牌表内 ⇒ 同一份 validate 放行
    const good = applyPlanPatch(plan, {
      ops: [{ op: "revise_opening", section: "chooseActive", entries: [{ characterDefId: 1306, reason: "换开局" }], reason: "r" }],
    })
    expect(good.ok).toBe(true)
    if (!good.ok) return
    expect(validateGamePlan(good.plan, ctx).issues.filter((i) => i.path.startsWith("opening"))).toEqual([])

    // 坏替换①：角色不在牌表
    const badChar = applyPlanPatch(plan, {
      ops: [{ op: "revise_opening", section: "chooseActive", entries: [{ characterDefId: 1403, reason: "幻觉角色" }], reason: "r" }],
    })
    expect(badChar.ok).toBe(true) // 合并层不做牌表校核（唯一来源 = validate）
    if (!badChar.ok) return
    const charIssues = validateGamePlan(badChar.plan, ctx).issues
    expect(charIssues.map((i) => i.path)).toContain("opening.chooseActive[0].characterDefId")
    expect(charIssues.find((i) => i.path === "opening.chooseActive[0].characterDefId")!.message).toContain("1403 not in deck")

    // 坏替换②：mulligan 引用牌表外的卡
    const badCard = applyPlanPatch(plan, {
      ops: [{ op: "revise_opening", section: "mulligan", entries: [{ keep: { cardDefId: 999999 }, reason: "幻觉卡" }], reason: "r" }],
    })
    if (!badCard.ok) return
    expect(validateGamePlan(badCard.plan, ctx).issues.map((i) => i.path)).toContain("opening.mulligan[0].keep.cardDefId")

    // 坏替换③：reroll 未知骰元素
    const badEl = applyPlanPatch(plan, {
      ops: [{ op: "revise_opening", section: "reroll", entries: [{ keepElements: ["blizzard"], reason: "幻觉元素" }], reason: "r" }],
    })
    if (!badEl.ok) return
    expect(validateGamePlan(badEl.plan, ctx).issues.map((i) => i.path)).toContain("opening.reroll[0].keepElements[0]")
  })
})

/**
 * 顶层段 op（`revise_budget` / `revise_values`，2026-10-11 修复批②）。
 *
 * 动机（`output/l1-integration-battles-20261010/OBSERVATIONS.md` §2/§10）：最有价值的修订
 * 场景是「删 / 改顶层 budget 配额」，而 patch 协议此前**没有任何 op 能表达它** ⇒
 * `plan.winRate` / `plan.avgRounds` 这类结果指标 claim 结构上无处可挂（claim 求值只读
 * `appliedOps[].falsifiableClaim`），27 条 verdict claim 最终全省略、`resultClaims` 从未产生。
 * 本 describe 钉住：① op 形态与合并语义（set / replace / remove）；② 层纪律与 portfolio
 * 归属；③ 合并结果过**同一份** validateGamePlan；④ claim 通道（deferred → 闸/离线回填）。
 */
describe("revise_budget / revise_values（顶层段 op，2026-10-11 修复批②）", () => {
  /** 一条合法的 perTurn 条目（`when` 非空 + 正整数 diceMax；口径与 validate 同步） */
  const entry = (diceMax: number) => ({ when: [{ field: "self.active.defId", op: "==", value: 1306 }], diceMax })

  it("parse：合法形态（set / null 删段 / layer / falsifiableClaim 透传）+ values 同形制", () => {
    const ok = parsePlanPatchCommand({
      ops: [{ op: "revise_budget", perTurn: [entry(4)], reason: "配额掐断技能窗口", falsifiableClaim: "plan.winRate >= 3" }],
    })
    expect(ok.ok).toBe(true)
    if (ok.ok) {
      // claim 是 op 级字段：这是结果指标族唯一的挂点
      expect(ok.cmd.ops[0]).toMatchObject({ op: "revise_budget", falsifiableClaim: "plan.winRate >= 3" })
    }
    expect(parsePlanPatchCommand({ ops: [{ op: "revise_budget", perTurn: null, reason: "闸无正当版本" }] }).ok).toBe(true)
    expect(parsePlanPatchCommand({ ops: [{ op: "revise_budget", perTurn: null, layer: "single:hongniu", reason: "r" }] }).ok).toBe(true)
    expect(parsePlanPatchCommand({ ops: [{ op: "revise_values", values: { "defId:332006": { value: 3 } }, reason: "价值表口径错" }] }).ok).toBe(true)
    expect(parsePlanPatchCommand({ ops: [{ op: "revise_values", values: null, reason: "整表无证据支持" }] }).ok).toBe(true)
    // 空 values 表合法（validate 只逐条校核键语法/数值域）
    expect(parsePlanPatchCommand({ ops: [{ op: "revise_values", values: {}, reason: "清空到空表" }] }).ok).toBe(true)
  })

  it("parse：拒收形态带指引（缺 perTurn / 空数组指路 null / 条目非对象 / 缺 values / layer 非法 / 未知键 / 缺 reason）", () => {
    const cases: Array<[unknown, string]> = [
      [{ op: "revise_budget", reason: "r" }, "perTurn is required"],
      [{ op: "revise_budget", perTurn: [], reason: "r" }, "empty array"],
      [{ op: "revise_budget", perTurn: [], reason: "r" }, "pass null to remove the budget section"],
      [{ op: "revise_budget", perTurn: [null], reason: "r" }, "perTurn[0] must be an object"],
      [{ op: "revise_budget", perTurn: ["3"], reason: "r" }, "perTurn[0] must be an object"],
      [{ op: "revise_budget", perTurn: null, layer: "single:", reason: "r" }, "layer is invalid"],
      [{ op: "revise_budget", perTurn: null, reason: "r", entries: [] }, "has unknown keys: entries"],
      [{ op: "revise_budget", perTurn: null }, "reason is required"],
      [{ op: "revise_values", reason: "r" }, "values is required"],
      [{ op: "revise_values", values: [1], reason: "r" }, "values is required"],
      [{ op: "revise_values", values: null, layer: "single:", reason: "r" }, "layer is invalid"],
      [{ op: "revise_values", values: {}, reason: "r", perTurn: [] }, "has unknown keys: perTurn"],
    ]
    for (const [op, needle] of cases) {
      const r = parsePlanPatchCommand({ ops: [op] })
      expect(r.ok, JSON.stringify(op)).toBe(false)
      if (!r.ok) expect(r.errors.join("\n")).toContain(needle)
    }
    // 合法键清单（错误文案即协议文档）
    const unknownKey = parsePlanPatchCommand({ ops: [{ op: "revise_budget", perTurn: null, reason: "r", budget: {} }] })
    if (!unknownKey.ok) {
      expect(unknownKey.errors.join("\n")).toContain("allowed keys for revise_budget: op / layer / perTurn / reason / falsifiableClaim")
    }
  })

  it("apply 单树：set（段缺失时创建）/ replace（整表替换）/ remove（null 删整个 budget 键）；原计划不被修改", () => {
    const plan = basePlan()
    expect(plan.budget).toBeUndefined()
    const entries = [entry(4)]
    const created = applyPlanPatch(plan, { ops: [{ op: "revise_budget", perTurn: entries, reason: "预算掐断技能窗口" }] })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    expect(created.plan.budget?.perTurn).toEqual([entry(4)])
    // 段整体替换语义 + 深拷贝：改源数组不影响合并树，原计划不被写入
    entries[0].diceMax = 99
    expect(created.plan.budget?.perTurn[0].diceMax).toBe(4)
    expect(plan.budget).toBeUndefined()
    expect(created.verdicts[0]).toMatchObject({ ruleRef: "budget", verdict: "revise", source: "patch" })
    expect(created.verdicts[0].justification).toContain("budget section created (1)")
    // 合成 ref 进白名单（否则 ruleRefWarnings 会把段键当成幻觉规则键）
    expect(isSyntheticPatchRef("budget")).toBe(true)
    expect(isSyntheticPatchRef("general:budget")).toBe(true)
    expect(isSyntheticPatchRef("single:hongniu:budget")).toBe(true)

    // replace：整表替换（旧条目不在表里即被删除——不做条目内拼接）
    const withBudget = created.plan
    const replaced = applyPlanPatch(withBudget, { ops: [{ op: "revise_budget", perTurn: [entry(3), entry(6)], reason: "按角色分派配额" }] })
    expect(replaced.ok).toBe(true)
    if (!replaced.ok) return
    expect(replaced.plan.budget?.perTurn.map((e) => e.diceMax)).toEqual([3, 6])
    expect(replaced.verdicts[0].justification).toContain("1 → 2 entries")

    // remove：null = 删除整个 budget 段（计划退回「无配额」，与从未声明逐字节同义）
    const removed = applyPlanPatch(replaced.plan, { ops: [{ op: "revise_budget", perTurn: null, reason: "闸的语义本身错位（spent >= diceMax 硬滤）" }] })
    expect(removed.ok).toBe(true)
    if (!removed.ok) return
    expect("budget" in removed.plan).toBe(false)
    expect(removed.verdicts[0].justification).toContain("budget section removed (had 2 entries)")
    // 删除幂等：无 budget 段时再删 = 零变化（不报错）
    const again = applyPlanPatch(plan, { ops: [{ op: "revise_budget", perTurn: null, reason: "r" }] })
    expect(again.ok).toBe(true)
    if (again.ok) expect("budget" in again.plan).toBe(false)
  })

  it("apply 单树：revise_values 设表 / 换表 / 删表；verdict 归因键 = values", () => {
    const plan = basePlan()
    const created = applyPlanPatch(plan, { ops: [{ op: "revise_values", values: { "defId:332006": { value: 3 }, "tag:food": { value: 1, perDie: 0.5 } }, reason: "食物被低估" }] })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    expect(Object.keys(created.plan.values ?? {})).toEqual(["defId:332006", "tag:food"])
    expect(created.verdicts[0]).toMatchObject({ ruleRef: "values", verdict: "revise", source: "patch" })
    expect(isSyntheticPatchRef("values")).toBe(true)
    expect(isSyntheticPatchRef("single:hongniu:values")).toBe(true)

    const replaced = applyPlanPatch(created.plan, { ops: [{ op: "revise_values", values: { "tag:food": { value: 2 } }, reason: "收敛到单一杠杆" }] })
    expect(replaced.ok).toBe(true)
    if (!replaced.ok) return
    expect(Object.keys(replaced.plan.values ?? {})).toEqual(["tag:food"])
    expect(replaced.verdicts[0].justification).toContain("2 → 1 entry")

    const removed = applyPlanPatch(replaced.plan, { ops: [{ op: "revise_values", values: null, reason: "价值表无采用通道" }] })
    expect(removed.ok).toBe(true)
    if (!removed.ok) return
    expect("values" in removed.plan).toBe(false)
    expect(removed.verdicts[0].justification).toContain("values section removed (had 1 entry)")
  })

  it("层纪律：单树目标带 layer 键被拒（与 add / set_fallback / revise_opening 同纪律）", () => {
    const plan = basePlan()
    for (const ops of [
      [{ op: "revise_budget", perTurn: null, layer: "general", reason: "r" }],
      [{ op: "revise_values", values: {}, layer: "single:hongniu", reason: "r" }],
    ]) {
      const r = applyPlanPatch(plan, { ops: ops as never })
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.errors.join("\n")).toContain("does not accept the layer key")
    }
  })

  it("portfolio 目标：必须带 layer 键、verdict 带层前缀、只有被触及层重算 planId", () => {
    const general = basePlan()
    general.planId = "ge0000000001"
    general.context = { deckCode: "ABC", opponent: { kind: "unknown_deck" } }
    const single = basePlan()
    single.planId = "si0000000001"
    single.context = { deckCode: "ABC", opponent: { kind: "known_deck", deckCode: "DEF" } }
    const target = { general, singles: [{ label: "hongniu", plan: single }] }

    const noLayer = applyPlanPatch(target, { ops: [{ op: "revise_budget", perTurn: null, reason: "r" }] })
    expect(noLayer.ok).toBe(false)
    if (!noLayer.ok) expect(noLayer.errors.join("\n")).toContain("must provide the layer key")

    const badLayer = applyPlanPatch(target, { ops: [{ op: "revise_values", values: {}, layer: "single:leihe", reason: "r" }] })
    expect(badLayer.ok).toBe(false)
    if (!badLayer.ok) expect(badLayer.errors.join("\n")).toContain("layer does not exist")

    const generalOldId = general.planId
    const singleOldId = single.planId
    const ok = applyPlanPatch(target, {
      ops: [
        { op: "revise_budget", layer: "single:hongniu", perTurn: null, reason: "该层配额掐断爆发", falsifiableClaim: "plan.winRate >= 5" },
        { op: "revise_values", layer: "general", values: { "tag:food": { value: 2 } }, reason: "跨组共同口径" },
      ],
    })
    expect(ok.ok).toBe(true)
    if (!ok.ok) return
    expect(ok.verdicts.map((v) => v.ruleRef).sort()).toEqual(["general:values", "single:hongniu:budget"])
    expect(ok.verdicts.every((v) => isSyntheticPatchRef(v.ruleRef))).toBe(true)
    // 顶层段按层归属（D2 同 opening）：只有被触及层重算 planId；谱系由定稿方写，
    // 机械合并不写（输入无该键 ⇒ 输出无）。parentPlanId 原样携带。
    expect(ok.portfolio.singles[0].plan.planId).not.toBe(singleOldId)
    expect("derivedFromPlanId" in ok.portfolio.singles[0].plan).toBe(false)
    expect(ok.portfolio.singles[0].plan.parentPlanId).toBe(single.parentPlanId)
    expect(ok.portfolio.general.planId).not.toBe(generalOldId)
    expect("derivedFromPlanId" in ok.portfolio.general).toBe(false)
    expect(ok.portfolio.general.parentPlanId).toBe(general.parentPlanId)
    // 原目标不被修改
    expect("budget" in general).toBe(false)
    expect(general.values).toBeUndefined()
  })

  it("合并结果过同一份 validateGamePlan：坏 budget / 坏 values 被拦，好表通过（合并层只判形状）", () => {
    const ctx = { deck: { characters: [1305, 1306], cards: [312010] } }
    const plan = basePlan()
    // 对照腿：基线无顶层段 ⇒ 零 budget/values issue
    expect(validateGamePlan(plan, ctx).issues.filter((i) => i.path.startsWith("budget") || i.path.startsWith("values"))).toEqual([])

    // 好表：合并层不做语义校核（唯一来源 = validate），同一份 validate 放行
    const good = applyPlanPatch(plan, {
      ops: [
        { op: "revise_budget", perTurn: [entry(4)], reason: "r" },
        { op: "revise_values", values: { "defId:332006": { value: 3 } }, reason: "r" },
      ],
    })
    expect(good.ok).toBe(true)
    if (!good.ok) return
    expect(validateGamePlan(good.plan, ctx).issues.filter((i) => i.path.startsWith("budget") || i.path.startsWith("values"))).toEqual([])

    // 坏 budget①：空 when（恒真配额）+ diceMax 非正整数
    const bad = applyPlanPatch(plan, { ops: [{ op: "revise_budget", perTurn: [{ when: [], diceMax: 0 }], reason: "r" }] })
    expect(bad.ok).toBe(true)
    if (!bad.ok) return
    const paths = validateGamePlan(bad.plan, ctx).issues.map((i) => i.path)
    expect(paths).toContain("budget.perTurn[0].when")
    expect(paths).toContain("budget.perTurn[0].diceMax")

    // 坏 budget②：条目未知键（合并层不拦，validate 拦）
    const extra = applyPlanPatch(plan, { ops: [{ op: "revise_budget", perTurn: [{ when: [{ field: "round", op: ">=", value: 1 }], diceMax: 3, bogus: 1 }], reason: "r" }] })
    expect(extra.ok).toBe(true)
    if (extra.ok) expect(validateGamePlan(extra.plan, ctx).issues.map((i) => i.path)).toContain("budget.perTurn[0].bogus")

    // 坏 budget③：空表是 schema 硬拒（parse 层已把 `[]` 指路到 `null`，这里钉 validate 侧同一判据）
    const emptyTable: GamePlanV1 = { ...basePlan(), budget: { perTurn: [] } }
    expect(validateGamePlan(emptyTable, ctx).issues.map((i) => i.path)).toContain("budget.perTurn")

    // 坏 values：键语法不在闭集（同一份 validate 的 values 腿）
    const badValues = applyPlanPatch(plan, { ops: [{ op: "revise_values", values: { bogus: { value: 1 } }, reason: "r" }] })
    expect(badValues.ok).toBe(true)
    if (badValues.ok) expect(validateGamePlan(badValues.plan, ctx).issues.map((i) => i.path)).toContain("values.bogus")
  })

  it("claim 通道：顶层段 op 的 falsifiableClaim 走 合并登记 deferred → 闸/离线回填；既有 op 同链路", () => {
    const plan = basePlan()
    const applied = applyPlanPatch(plan, {
      ops: [{ op: "revise_budget", perTurn: null, reason: "配额是硬闸，删掉是唯一强度变更", falsifiableClaim: "plan.winRate >= 3" }],
    })
    expect(applied.ok).toBe(true)
    if (!applied.ok) return
    // ① 合并热路径（与 run-plan-reflect 同一调用形态）：结果指标族只登记 deferred
    const meshClaims = evaluateMeshClaims(applied.appliedOps.map((o) => o.falsifiableClaim), [])
    expect(meshClaims).toHaveLength(1)
    expect(meshClaims[0]).toMatchObject({ granularity: "result", metric: "plan.winRate", status: "deferred" })
    expect(meshClaims[0].detail).toContain("deferred at merge time")

    // ② 落档：无配对读数 ⇒ 仍 deferred（不落 hit/miss 假账）；有结果指标 claim 时才写键
    const report = createReplayReport(plan.planId)
    recordPatchReplay(report, { opsCount: applied.appliedOps.length, assertions: [], meshClaims, fallbackRate: { base: 0.1, next: 0.1 } })
    const unsettled = recordResultClaims(report, null)
    expect(unsettled?.claims.map((c) => c.status)).toEqual(["deferred"])
    expect(unsettled?.reading).toBeNull()

    // ③ 第二层求值：配对读数（N≥20）⇒ hit / miss
    expect(recordResultClaims(report, resultReadingOfPaired("plan:gate", [{ pairs: 20, winRatePp: 5.5 }]))?.claims[0].status).toBe("hit")
    expect(recordResultClaims(report, resultReadingOfPaired("plan:gate", [{ pairs: 20, winRatePp: 1.0 }]))?.claims[0].status).toBe("miss")
    // ④ 样本不足（< RESULT_CLAIM_MIN_PAIRS）⇒ 仍 deferred（"样本不足不下结论"）
    expect(recordResultClaims(report, resultReadingOfPaired("plan:gate", [{ pairs: 6, winRatePp: 40 }]))?.claims[0].status).toBe("deferred")

    // ⑤ 无结果指标 claim ⇒ 整键缺省（旧产物逐字节不变的兼容硬约束）
    const plain = createReplayReport(plan.planId)
    const structureOnly = evaluateMeshClaims(["unreachableEdges == 0"], [])
    recordPatchReplay(plain, { opsCount: 1, assertions: [], meshClaims: structureOnly, fallbackRate: { base: 0, next: 0 } })
    expect(recordResultClaims(plain, null)).toBeNull()
    expect(plain.resultClaims).toBeUndefined()

    // ⑥ 既有 op 回归：revise_opening 的 claim 走完全同一条链路（op 泛化读 claim）
    const opening = applyPlanPatch(plan, {
      ops: [{ op: "revise_opening", section: "chooseActive", entries: [{ characterDefId: 1306, reason: "换开局" }], reason: "开局路线是缺陷", falsifiableClaim: "plan.avgRounds <= -0.5" }],
    })
    expect(opening.ok).toBe(true)
    if (opening.ok) {
      const evals = evaluateMeshClaims(opening.appliedOps.map((o) => o.falsifiableClaim), [])
      expect(evals[0]).toMatchObject({ granularity: "result", metric: "plan.avgRounds", status: "deferred" })
    }

    // ⑦ 纪律边界不变：rule 级散文 claim 仍落 unparsable（顶层段 op 不改变 claim 语法）
    expect(evaluateMeshClaims(["global:6 perRuleHits should turn positive"], [])[0].status).toBe("unparsable")
  })
})

// ── P1-7 原子提交（atomicSet）：整组一次落地 + 声明合并后 planId ───────────────

/** 与 reflect 收尾同口径的内容寻址 planId（normalize 后算；planId 本身不进哈希） */
function contentAddressedPlanId(plan: GamePlanV1): string {
  return computePlanId(normalizePlanNumericFields(structuredClone(plan)))
}

function atomicCandidateOf(over: Partial<{ sha256: string; planId: string; parentPlanId: string | null; diffSummary: Record<string, number> }> = {}) {
  return {
    sha256: "a".repeat(64),
    planId: "c".repeat(12),
    parentPlanId: "b".repeat(12),
    diffSummary: { opening: 2, rules: 3 },
    ...over,
  }
}

describe("atomicSet：形状与解析（P1-7）", () => {
  it("合法 atomicSet（含整包绑定）通过；旧输入不新增任何键", () => {
    const parsed = parsePlanPatchCommand({
      ops: [{ op: "remove", ruleRef: "global:5", reason: "r" }],
      atomicSet: { planId: "a".repeat(12), candidatePlan: atomicCandidateOf() },
    })
    expect(parsed.ok).toBe(true)
    if (parsed.ok) {
      expect(parsed.cmd.atomicSet).toEqual({
        planId: "a".repeat(12),
        candidatePlan: atomicCandidateOf(),
      })
    }
    const legacy = parsePlanPatchCommand({ ops: [{ op: "remove", ruleRef: "global:5", reason: "r" }] })
    expect(legacy.ok).toBe(true)
    // 旧输入：键缺省（不出现 atomicSet: undefined，旧对象形状逐字节不变）
    if (legacy.ok) expect(Object.keys(legacy.cmd)).toEqual(["ops", "predictionPostmortem", "predictions"])
  })

  it("形状错误整条命令拒绝（非法 planId / sha256 / parentPlanId / 缺 diffSummary / 未知键）", () => {
    const bad = [
      { planId: "A".repeat(12) },
      { planId: "a".repeat(11) },
      { planId: "a".repeat(12), candidatePlan: atomicCandidateOf({ sha256: "b".repeat(63) }) },
      { planId: "a".repeat(12), candidatePlan: atomicCandidateOf({ planId: "not-a-plan-id" }) },
      { planId: "a".repeat(12), candidatePlan: { ...atomicCandidateOf(), parentPlanId: 7 } },
      { planId: "a".repeat(12), candidatePlan: { sha256: "a".repeat(64), planId: "c".repeat(12), parentPlanId: null } },
      { planId: "a".repeat(12), candidatePlan: atomicCandidateOf({ diffSummary: { rules: -1 } }) },
      { planId: "a".repeat(12), extra: true },
      { planId: "a".repeat(12), candidatePlan: { ...atomicCandidateOf(), extra: true } },
    ]
    for (const atomicSet of bad) {
      const r = parsePlanPatchCommand({ ops: [{ op: "remove", ruleRef: "global:5", reason: "r" }], atomicSet })
      expect(r.ok, JSON.stringify(atomicSet)).toBe(false)
    }
    // 直接调 parsePlanPatchAtomicSet：非对象也拒
    expect(parsePlanPatchAtomicSet(null).ok).toBe(false)
    expect(parsePlanPatchAtomicSet([]).ok).toBe(false)
  })

  it("atomicSet 走独立 op 上限（MAX_ATOMIC_SET_OPS），普通 patch 仍是 maxOps", () => {
    expect(MAX_ATOMIC_SET_OPS).toBeGreaterThan(8)
    const op = { op: "remove", ruleRef: "global:5", reason: "r" }
    const atomicOk = parsePlanPatchCommand({ ops: Array.from({ length: MAX_ATOMIC_SET_OPS }, () => op), atomicSet: { planId: "a".repeat(12) } })
    expect(atomicOk.ok).toBe(true)
    const atomicTooMany = parsePlanPatchCommand({ ops: Array.from({ length: MAX_ATOMIC_SET_OPS + 1 }, () => op), atomicSet: { planId: "a".repeat(12) } })
    expect(atomicTooMany.ok).toBe(false)
    if (!atomicTooMany.ok) expect(atomicTooMany.errors[0]).toContain("atomicSet submission accepts at most")
    const plainTooMany = parsePlanPatchCommand({ ops: Array.from({ length: 9 }, () => op) }, { maxOps: 8 })
    expect(plainTooMany.ok).toBe(false)
    if (!plainTooMany.ok) expect(plainTooMany.errors[0]).toContain("at most 8")
  })
})

describe("atomicSetCommitOf：声明的合并后 planId 必须等于服务端重算值（P1-7）", () => {
  function mergedOf(base: GamePlanV1) {
    const applied = applyPlanPatch(base, {
      ops: [
        { op: "revise", ruleRef: "global:5", when: [{ field: "dice.geo", op: ">=", value: 2 }], reason: "r" },
        { op: "add", when: [], then: { action_case: "declareEnd" }, reason: "r" },
      ],
    })
    if (!applied.ok) throw new Error(applied.errors.join("; "))
    return applied
  }

  it("相符 ⇒ 推进并产出内容寻址 patchSetId（同输入同 id）", () => {
    const base = basePlan()
    const applied = mergedOf(base)
    const mergedPlanId = contentAddressedPlanId(applied.plan)
    const atomicSet = { planId: mergedPlanId, candidatePlan: atomicCandidateOf({ planId: mergedPlanId, parentPlanId: base.planId }) }
    const commit = atomicSetCommitOf({ atomicSet, basePlanId: base.planId, mergedPlanId, ops: applied.appliedOps, layer: "single:hongniu" })
    expect(commit.ok).toBe(true)
    if (!commit.ok) return
    expect(commit.record.patchSetId).toMatch(/^patchset-[0-9a-f]{16}$/)
    expect(commit.record).toMatchObject({ planId: mergedPlanId, basePlanId: base.planId, opsCount: 2, layer: "single:hongniu" })
    // 内容寻址：同 base + 同 planId + 同 ops ⇒ 同 id
    expect(atomicPatchSetIdOf({ basePlanId: base.planId, planId: mergedPlanId, ops: applied.appliedOps })).toBe(commit.record.patchSetId)
    // 换个 base ⇒ 换 id（身份含被替换对象）
    expect(atomicPatchSetIdOf({ basePlanId: "f".repeat(12), planId: mergedPlanId, ops: applied.appliedOps })).not.toBe(commit.record.patchSetId)
  })

  it("声明 planId 与合并后重算不符 ⇒ 整组拒绝，且 base 树未被部分应用", () => {
    const base = basePlan()
    const before = structuredClone(base)
    const applied = mergedOf(base)
    const mergedPlanId = contentAddressedPlanId(applied.plan)
    const commit = atomicSetCommitOf({ atomicSet: { planId: "f".repeat(12) }, basePlanId: base.planId, mergedPlanId, ops: applied.appliedOps })
    expect(commit.ok).toBe(false)
    if (!commit.ok) {
      expect(commit.errors.join("\n")).toContain("the whole op group was rejected")
      expect(commit.errors.join("\n")).toContain("no partial application")
    }
    // applyPlanPatch 返回的是新树；调用方在 commit 失败时不会推进 —— base 逐字段不变。
    expect(base).toEqual(before)
  })

  it("op 级预检失败（闭合集合）⇒ 整条命令拒绝、无部分应用", () => {
    const base = basePlan()
    const before = structuredClone(base)
    const applied = applyPlanPatch(base, {
      ops: [
        { op: "revise", ruleRef: "global:5", when: [], reason: "r" },
        { op: "remove", ruleRef: "global:999", reason: "r" },
      ],
    })
    expect(applied.ok).toBe(false)
    expect(base).toEqual(before)
  })

  it("candidatePlan.planId 与合并结果不符 ⇒ 拒绝（提交的整包不是受测整包）", () => {
    const base = basePlan()
    const applied = mergedOf(base)
    const mergedPlanId = contentAddressedPlanId(applied.plan)
    const commit = atomicSetCommitOf({
      atomicSet: { planId: mergedPlanId, candidatePlan: atomicCandidateOf({ planId: "e".repeat(12), parentPlanId: base.planId }) },
      basePlanId: base.planId,
      mergedPlanId,
      ops: applied.appliedOps,
    })
    expect(commit.ok).toBe(false)
    if (!commit.ok) expect(commit.errors.join("\n")).toContain("the committed package is not the tested candidate")
  })

  it("opening-only 的 op 组合不出受测整包的 planId（只抄一节 opening 无法冒充整包提交）", () => {
    const base: GamePlanV1 = {
      ...basePlan(),
      opening: { chooseActive: [{ characterDefId: 1104, reason: "base" }], mulligan: [], reroll: [] },
    }
    // 受测整包：opening + 规则一起改
    const packageApplied = applyPlanPatch(base, {
      ops: [
        { op: "revise_opening", section: "chooseActive", entries: [{ characterDefId: 1306, reason: "cand" }], reason: "r" },
        { op: "revise", ruleRef: "global:5", when: [{ field: "dice.geo", op: ">=", value: 2 }], reason: "r" },
      ],
    })
    expect(packageApplied.ok).toBe(true)
    const packagePlanId = packageApplied.ok ? contentAddressedPlanId(packageApplied.plan) : ""
    // 只抄 opening：合并 planId 必然不同 ⇒ 声明的整包 planId 对不上
    const openingOnly = applyPlanPatch(base, {
      ops: [{ op: "revise_opening", section: "chooseActive", entries: [{ characterDefId: 1306, reason: "cand" }], reason: "r" }],
    })
    expect(openingOnly.ok).toBe(true)
    const openingOnlyPlanId = openingOnly.ok ? contentAddressedPlanId(openingOnly.plan) : ""
    expect(openingOnlyPlanId).not.toBe(packagePlanId)
    const commit = atomicSetCommitOf({
      atomicSet: { planId: packagePlanId, candidatePlan: atomicCandidateOf({ planId: packagePlanId, parentPlanId: base.planId }) },
      basePlanId: base.planId,
      mergedPlanId: openingOnlyPlanId,
      ops: openingOnly.ok ? openingOnly.appliedOps : [],
    })
    expect(commit.ok).toBe(false)
  })
})

describe("atomicSetCommitOf：candidatePlan.parentPlanId 必核（复核 M2）", () => {
  it("parent ≠ basePlanId ⇒ 整组拒绝（父代不同 = 不同包）；parent = basePlanId ⇒ 通过", () => {
    const base = basePlan()
    const applied = applyPlanPatch(base, {
      ops: [{ op: "revise", ruleRef: "global:5", when: [{ field: "dice.geo", op: ">=", value: 2 }], reason: "r" }],
    })
    expect(applied.ok).toBe(true)
    if (!applied.ok) return
    const mergedPlanId = contentAddressedPlanId(applied.plan)
    const bad = atomicSetCommitOf({
      atomicSet: { planId: mergedPlanId, candidatePlan: atomicCandidateOf({ planId: mergedPlanId, parentPlanId: "f".repeat(12) }) },
      basePlanId: base.planId,
      mergedPlanId,
      ops: applied.appliedOps,
      layer: "single:hongniu",
    })
    expect(bad.ok).toBe(false)
    if (!bad.ok) {
      expect(bad.errors.join("\n")).toContain("does not equal the replaced plan's planId")
      expect(bad.errors.join("\n")).toContain("must descend from the tree it replaces")
      expect(bad.errors.join("\n")).toContain("nothing was applied")
    }
    const good = atomicSetCommitOf({
      atomicSet: { planId: mergedPlanId, candidatePlan: atomicCandidateOf({ planId: mergedPlanId, parentPlanId: base.planId }) },
      basePlanId: base.planId,
      mergedPlanId,
      ops: applied.appliedOps,
      layer: "single:hongniu",
    })
    expect(good.ok).toBe(true)
  })
})

// ── P1-4：revise_roles（职责段整段替换 / 删除；与原子提交兼容）──────────────

describe("revise_roles（P1-4 职责段 op）", () => {
  it("parse：roles 对象 / null 合法；缺 roles、非对象、未知键拒绝", () => {
    const ok = parsePlanPatchCommand({ ops: [{ op: "revise_roles", roles: { carry: [1104] }, reason: "职责" }] })
    expect(ok.ok).toBe(true)
    if (ok.ok) expect(ok.cmd.ops[0]).toMatchObject({ op: "revise_roles", roles: { carry: [1104] } })
    expect(parsePlanPatchCommand({ ops: [{ op: "revise_roles", roles: null, reason: "删段" }] }).ok).toBe(true)
    expect(parsePlanPatchCommand({ ops: [{ op: "revise_roles", reason: "缺 roles" }] }).ok).toBe(false)
    expect(parsePlanPatchCommand({ ops: [{ op: "revise_roles", roles: [], reason: "数组" }] }).ok).toBe(false)
    const unknown = parsePlanPatchCommand({ ops: [{ op: "revise_roles", roles: {}, reason: "r", roles_old: {} }] })
    expect(unknown.ok).toBe(false)
    if (!unknown.ok) expect(unknown.errors.join("\n")).toContain("allowed keys for revise_roles: op / layer / roles / reason / falsifiableClaim")
  })

  it("apply：创建 / 整段替换 / null 删除；原计划不被修改", () => {
    const base = basePlan()
    const created = applyPlanPatch(base, {
      ops: [{ op: "revise_roles", roles: { opening: 1104, carry: [1507, 1104] }, reason: "声明职责" }],
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    expect(created.plan.roles).toEqual({ opening: 1104, carry: [1507, 1104] })
    expect((base as unknown as Record<string, unknown>).roles).toBeUndefined()
    expect(created.verdicts[0]).toMatchObject({ ruleRef: "roles", verdict: "revise", source: "patch" })

    const replaced = applyPlanPatch(created.plan, {
      ops: [{ op: "revise_roles", roles: { carry: [1104] }, reason: "换主 C" }],
    })
    expect(replaced.ok).toBe(true)
    if (!replaced.ok) return
    expect(replaced.plan.roles).toEqual({ carry: [1104] })

    const removed = applyPlanPatch(replaced.plan, {
      ops: [{ op: "revise_roles", roles: null, reason: "删职责段" }],
    })
    expect(removed.ok).toBe(true)
    if (!removed.ok) return
    expect((removed.plan as unknown as Record<string, unknown>).roles).toBeUndefined()
    expect(computePlanId(removed.plan)).toBe(computePlanId(base))
  })

  it("roles 进入 computePlanId：创建 / 替换改 id，删除回到旧 id", () => {
    const base = basePlan()
    const created = applyPlanPatch(base, {
      ops: [{ op: "revise_roles", roles: { carry: [1104, 1507] }, reason: "职责" }],
    })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    expect(computePlanId(created.plan)).not.toBe(computePlanId(base))
    const replaced = applyPlanPatch(created.plan, {
      ops: [{ op: "revise_roles", roles: { carry: [1507] }, reason: "换主 C" }],
    })
    expect(replaced.ok).toBe(true)
    if (!replaced.ok) return
    expect(computePlanId(replaced.plan)).not.toBe(computePlanId(created.plan))
    const removed = applyPlanPatch(replaced.plan, {
      ops: [{ op: "revise_roles", roles: null, reason: "删职责段" }],
    })
    expect(removed.ok).toBe(true)
    if (!removed.ok) return
    expect(computePlanId(removed.plan)).toBe(computePlanId(base))
  })

  it("原子提交：roles 整段 + 规则修订按合并后 planId 全或无（整包绑定与 roles 改动兼容）", () => {
    const base = basePlan()
    const ops = [
      { op: "revise_roles" as const, roles: { opening: 1104, carry: [1507, 1104], skillChain: [{ round: 2, characterDefId: 1104, skillType: "elemental_skill" as const, reason: "R2 技能" }] }, reason: "职责" },
      { op: "revise" as const, ruleRef: "global:5", when: [{ field: "dice.geo+omni", op: ">=", value: 2 }], reason: "补支付" },
    ]
    const parsed = parsePlanPatchCommand({ ops, atomicSet: { planId: "0".repeat(12) } })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const applied = applyPlanPatch(base, parsed.cmd)
    expect(applied.ok).toBe(true)
    if (!applied.ok) return
    const mergedPlanId = contentAddressedPlanId(applied.plan)
    expect(mergedPlanId).not.toBe(contentAddressedPlanId(base))
    const good = atomicSetCommitOf({
      atomicSet: { planId: mergedPlanId, candidatePlan: atomicCandidateOf({ planId: mergedPlanId, parentPlanId: base.planId, diffSummary: { roles: 1, rules: 1 } }) },
      basePlanId: base.planId,
      mergedPlanId,
      ops: applied.appliedOps,
    })
    expect(good.ok).toBe(true)
    const bad = atomicSetCommitOf({
      atomicSet: { planId: "f".repeat(12) },
      basePlanId: base.planId,
      mergedPlanId,
      ops: applied.appliedOps,
    })
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.errors.join("\n")).toContain("whole op group was rejected")
  })
})

describe("atomicSet.useCandidateOps：服务端候选 payload 形状（P1-7）", () => {
  const planId = "c".repeat(12)
  const opsSha = "a".repeat(64)
  const atomicOf = (over: Record<string, unknown> = {}) => ({
    planId,
    candidatePlan: atomicCandidateOf({ planId }),
    useCandidateOps: true,
    candidateOpsSha256: opsSha,
    ...over,
  })

  it("ops 必须缺席；解析后 cmd.ops 为空数组（由 reflect 从审计绑定填充）", () => {
    const parsed = parsePlanPatchCommand({ atomicSet: atomicOf() })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.cmd.ops).toEqual([])
    expect(parsed.cmd.atomicSet).toMatchObject({ useCandidateOps: true, candidateOpsSha256: opsSha })
  })

  it("同时传 ops（含空数组）⇒ 拒绝（模型不得转录）", () => {
    for (const ops of [[], [{ op: "remove", ruleRef: "global:5", reason: "r" }]]) {
      const r = parsePlanPatchCommand({ ops, atomicSet: atomicOf() })
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.errors.join("\n")).toContain("do not send")
    }
  })

  it("缺 candidatePlan / 缺 candidateOpsSha256 / 非法 sha / 无 useCandidateOps 却带 sha ⇒ 拒绝", () => {
    const bad = [
      atomicOf({ candidatePlan: undefined }),
      atomicOf({ candidateOpsSha256: undefined }),
      atomicOf({ candidateOpsSha256: "A".repeat(64) }),
      { planId, candidatePlan: atomicCandidateOf({ planId }), candidateOpsSha256: opsSha },
    ]
    for (const atomicSet of bad) {
      const r = parsePlanPatchCommand({ atomicSet })
      expect(r.ok).toBe(false)
    }
  })

  it("atomicSetCommitOf 记录 useCandidateOps / candidateOpsSha256 / patchSetId（服务端 payload 留痕）", () => {
    const base = basePlan()
    const applied = applyPlanPatch(base, { ops: [{ op: "revise", ruleRef: "global:5", when: [{ field: "dice.geo", op: ">=", value: 2 }], reason: "r" }] })
    expect(applied.ok).toBe(true)
    if (!applied.ok) return
    const mergedPlanId = contentAddressedPlanId(applied.plan)
    const payloadSha = patchOpsSha256Of(applied.appliedOps)
    const commit = atomicSetCommitOf({
      atomicSet: {
        planId: mergedPlanId,
        candidatePlan: atomicCandidateOf({ planId: mergedPlanId, parentPlanId: base.planId }),
        useCandidateOps: true,
        candidateOpsSha256: payloadSha,
      },
      basePlanId: base.planId,
      mergedPlanId,
      ops: applied.appliedOps,
    })
    expect(commit.ok).toBe(true)
    if (!commit.ok) return
    expect(commit.record).toMatchObject({ useCandidateOps: true, candidateOpsSha256: payloadSha })
    expect(commit.record.patchSetId).toMatch(/^patchset-[0-9a-f]{16}$/)
  })
})

/**
 * t1：**当前树 ruleRef / 插入锚点反馈**（2026-11-11 修复批）。
 *
 * 真实现场（`output/decision-value-counterfactual-20261110`，treatment 第 2 次重跑、
 * ds-d4 第 3 轮）：模型写 `{"op":"add","layer":"general","position":{"after":"general:47"}}`，
 * `general:47` 少了 `global:` 段；服务端只回一句 `has an invalid ruleRef: general:47`，
 * 模型既不知道正确形态、也不知道 47 上是哪条规则 ⇒ 整批拒绝、白烧一轮。
 *
 * 本组用例的 fixture = 从该现场**逐字提取**的：
 * - 规则树 = `treatment-r1/portfolios/deepseek-flash/v4.0/4/plans/general.r0.json`（25 条
 *   general 规则 + `early_game` 两条）与 `single.7.r0.json`（6 条），只保留定位相关的
 *   `priority` / `then`（`discard` 明细与锚点无关，已省略）；
 * - 命令 = `attempt-2-scene/.../reflect.transcript.jsonl` 第 3 轮 `raw` 的两个 `add` op
 *   （`position.after: "general:47"` / `position.before: "general:49"`），`when`/`then`/`reason`
 *   逐字保留。原轮另有 6 个 `revise` op，它们通过闭集检查，与本失败无关。
 *
 * 覆盖：① 首次拒绝即给可用锚点（含动作/卡）；② control（无索引）逐字节不变；
 * ③ 只诊断不改写（不猜、不替模型选、不改树）；④ 增删后的键漂移；⑤ general/single 同
 * priority 隔离；⑥ phase 锚点与形态近似；⑦ 落盘归档绑定。
 */
describe("t1：当前树锚点反馈（ruleRef / position 插入锚点）", () => {
  /** 规则树里的定位面（从落盘 general.r0.json / single.7.r0.json 逐条抄出） */
  const DS_D4_GENERAL_RULES: Array<{ priority: number; then: Record<string, unknown> }> = [
    { priority: 10, then: { action_case: "useSkill", kills: true } },
    { priority: 11, then: { action_case: "playCard", card_def_id: 333002, target: 1401 } },
    { priority: 12, then: { action_case: "useSkill", skill_type: "burst" } },
    { priority: 13, then: { action_case: "playCard", card_def_id: 332008 } },
    { priority: 14, then: { action_case: "playCard", card_def_id: 333003 } },
    { priority: 15, then: { action_case: "playCard", card_def_id: 333006 } },
    { priority: 16, then: { action_case: "switchActive", target: 1703 } },
    { priority: 17, then: { action_case: "switchActive", target: 1203 } },
    { priority: 18, then: { action_case: "playCard", card_def_id: 332005 } },
    { priority: 19, then: { action_case: "playCard", card_def_id: 330002 } },
    { priority: 22, then: { action_case: "playCard", card_def_id: 332002 } },
    { priority: 23, then: { action_case: "playCard", card_def_id: 332006 } },
    { priority: 25, then: { action_case: "playCard", card_def_id: 332004 } },
    { priority: 26, then: { action_case: "playCard", card_def_id: 312004 } },
    { priority: 27, then: { action_case: "switchActive", target: 1703 } },
    { priority: 28, then: { action_case: "switchActive", target: 1401 } },
    { priority: 29, then: { action_case: "switchActive", target: 1401 } },
    { priority: 30, then: { action_case: "useSkill", skill_def_id: 14012 } },
    { priority: 31, then: { action_case: "useSkill", skill_def_id: 17032 } },
    { priority: 32, then: { action_case: "useSkill", skill_def_id: 12032 } },
    { priority: 40, then: { action_case: "useSkill", skill_type: "normal_attack" } },
    { priority: 45, then: { action_case: "elementalTuning" } },
    { priority: 46, then: { action_case: "elementalTuning" } },
    { priority: 47, then: { action_case: "elementalTuning" } },
    { priority: 49, then: { action_case: "useSkill" } },
  ]
  const DS_D4_SINGLE_RULES: Array<{ priority: number; then: Record<string, unknown> }> = [
    { priority: 5, then: { action_case: "switchActive", target: 1203 } },
    { priority: 6, then: { action_case: "switchActive", target: 1703 } },
    { priority: 7, then: { action_case: "switchActive", target: 1203 } },
    { priority: 8, then: { action_case: "playCard", card_def_id: 331801 } },
    { priority: 9, then: { action_case: "useSkill", skill_type: "normal_attack" } },
    { priority: 10, then: { action_case: "playCard", card_def_id: 333011 } },
  ]
  /** ds-d4 第 3 轮的两个 add op（逐字；`general:47` / `general:49` 缺少 `global:` 段） */
  const DS_D4_TURN3_ADDS = [
    {
      op: "add",
      layer: "general",
      scope: "global",
      position: { after: "general:47" },
      when: [
        { field: "dice.total", op: ">=", value: 2 },
        { field: "hand.hasCard.332008", op: "==", value: true },
        { field: "self.active.energy", op: ">=", value: 2 },
        { field: "self.active.energy", op: "<", value: "$self.active.maxEnergy" },
      ],
      then: { action_case: "playCard", card_def_id: 332008 },
      reason: "2-dice tail: 星天之兆 fills energy instead of ending the round (game-0001 seq7); below skills, so only dice no skill can use go here",
    },
    {
      op: "add",
      layer: "general",
      scope: "global",
      position: { before: "general:49" },
      when: [
        { field: "dice.total", op: ">=", value: 2 },
        { field: "hand.hasCard.332004", op: "==", value: true },
      ],
      then: { action_case: "playCard", card_def_id: 332004 },
      reason: "2 dice + 运筹帷幄 in hand ended the round (game-0002 seq22); last in chain, so it only spends dice no skill can use",
    },
  ]

  function treeOf(planId: string, rules: Array<{ priority: number; then: Record<string, unknown> }>, phases: unknown[] = []): GamePlanV1 {
    const tree = {
      version: "GamePlanV1",
      planId,
      parentPlanId: null,
      createdAt: "2026-11-10T00:00:00Z",
      author: "fixture",
      context: { deckCode: "ABC", opponent: { kind: "unknown_deck" } },
      predictions: { winRateEstimate: 0.5, expectedRounds: 7, confidence: 0.5, keyThreats: [] },
      opening: { chooseActive: [], mulligan: [], reroll: [] },
      rules: rules.map((rule) => ({ ...rule, reason: `p${rule.priority}` })),
      phases,
      fallback: { policy: "conservative" },
    }
    return tree as unknown as GamePlanV1
  }

  /** ds-d4 第 3 轮的 portfolio 目标（general 25 条 + early_game 2 条，single:7 6 条） */
  function dsD4Target(): { general: GamePlanV1; singles: Array<{ label: string; plan: GamePlanV1 }> } {
    const phases = [{
      phaseId: "early_game",
      when: [{ field: "round", op: "==", value: 1 }],
      rules: [
        { priority: 20, then: { action_case: "playCard", card_def_id: 321011 }, reason: "p20" },
        { priority: 21, then: { action_case: "playCard", card_def_id: 322007 }, reason: "p21" },
      ],
    }]
    return {
      general: treeOf("ge0000000004", DS_D4_GENERAL_RULES, phases),
      singles: [{ label: "7", plan: treeOf("si0000000007", DS_D4_SINGLE_RULES) }],
    }
  }

  /** 把两个 add op 的裸层前缀锚点修成 canonical 键（模型按反馈就能写出的形态） */
  function repairedOps(): Array<Record<string, unknown>> {
    return (structuredClone(DS_D4_TURN3_ADDS) as Array<Record<string, unknown>>).map((op) => {
      const position = op.position as { before?: string; after?: string }
      const fix = (key: string): string => key.replace(/^(general|single:[^:]+):(\d+(?:\.\d+)?)$/, "$1:global:$2")
      return position.before !== undefined
        ? { ...op, position: { before: fix(position.before) } }
        : { ...op, position: { after: fix(position.after as string) } }
    })
  }

  it("真实 ds-d4 第 3 轮：首次拒绝即给出可用锚点（同层键 + 动作/卡）", () => {
    const target = dsD4Target()
    const index = patchAnchorIndexOf(target)
    const parsed = parsePlanPatchCommand({ ops: structuredClone(DS_D4_TURN3_ADDS) }, { anchorIndex: index })
    expect(parsed.ok).toBe(false)
    if (parsed.ok) return
    expect(parsed.errors).toHaveLength(2)
    const [afterErr, beforeErr] = parsed.errors
    // 形态事实 + 可用锚点（含 then 动作）+ 该链的 priority 清单
    expect(afterErr).toContain('"general:47" is a layer prefix plus a bare priority')
    expect(afterErr).toContain('did you mean "general:global:47"')
    expect(afterErr).toContain("general:global:47 (then=elementalTuning)")
    expect(afterErr).toContain("the global chain has 25 rule(s) at priorities")
    expect(beforeErr).toContain('did you mean "general:global:49"')
    expect(beforeErr).toContain("general:global:49 (then=useSkill)")

    // 按反馈改写的同一命令能合并 ⇒ 锚点确实「可用」（两条新规则落进 47/49 之间）
    const applied = applyPlanPatch(target, { ops: repairedOps() as never }, { anchorIndex: index })
    expect(applied.ok).toBe(true)
    if (!applied.ok) return
    const rules = applied.portfolio.general.rules!
    expect(rules.map((r) => r.priority).sort((a, b) => a - b)).toContain(48)
    expect(rules.map((r) => r.priority).sort((a, b) => a - b)).toContain(48.5)
    expect(rules.find((r) => r.priority === 48)!.then).toMatchObject({ action_case: "playCard", card_def_id: 332008 })
    expect(rules.find((r) => r.priority === 48.5)!.then).toMatchObject({ action_case: "playCard", card_def_id: 332004 })
  })

  it("control 路径逐字节不变：不给索引时错误文案恰好是旧的两句（无任何候选）", () => {
    const parsed = parsePlanPatchCommand({ ops: structuredClone(DS_D4_TURN3_ADDS) })
    expect(parsed.ok).toBe(false)
    if (parsed.ok) return
    expect(parsed.errors).toEqual([
      "ops[0].position.after has an invalid ruleRef: general:47",
      "ops[1].position.before has an invalid ruleRef: general:49",
    ])
  })

  it("只诊断、不改写：候选不唯一时不说 did you mean，输入树零改动", () => {
    const target = dsD4Target()
    const before = JSON.stringify(target)
    const index = patchAnchorIndexOf(target)
    // 48 在树里不存在，47 与 49 等距 ⇒ 只列最近候选，不猜
    const ambiguous = applyPlanPatch(target, {
      ops: [{ op: "add", layer: "general", position: { after: "general:global:48" }, then: { action_case: "declareEnd" }, reason: "r" }],
    }, { anchorIndex: index })
    expect(ambiguous.ok).toBe(false)
    if (ambiguous.ok) return
    const msg = ambiguous.errors.join("\n")
    expect(msg).toContain("nearest anchor(s) to priority 48")
    expect(msg).toContain("general:global:47 (then=elementalTuning)")
    expect(msg).toContain("general:global:49 (then=useSkill)")
    expect(msg).not.toContain("did you mean")
    // 没有任何 op 被应用、也没有任何规则被改写（索引是只读摘录）
    expect(JSON.stringify(target)).toBe(before)
  })

  it("增删规则后的键漂移：删掉 47 后旧锚点给出按新树重建的最近候选", () => {
    const target = dsD4Target()
    const removed = applyPlanPatch(target, { ops: [{ op: "remove", ruleRef: "general:global:47", reason: "死规则" }] })
    expect(removed.ok).toBe(true)
    if (!removed.ok) return
    // 每次解析都用**当前**工作树重建索引（删除已生效）
    const index = patchAnchorIndexOf(removed.portfolio)
    const stale = applyPlanPatch(removed.portfolio, {
      ops: [{ op: "add", layer: "general", position: { before: "general:global:47" }, then: { action_case: "declareEnd" }, reason: "r" }],
    }, { anchorIndex: index })
    expect(stale.ok).toBe(false)
    if (stale.ok) return
    const msg = stale.errors.join("\n")
    expect(msg).toContain("the global chain has 24 rule(s) at priorities")
    expect(msg).toContain("nearest anchor(s) to priority 47: general:global:46 (then=elementalTuning), general:global:45 (then=elementalTuning), general:global:49 (then=useSkill)")
    // 已被删掉的键不再作为可用锚点出现（只作为「模型写的那个键」出现）
    expect(msg).not.toContain("general:global:47 (then=")
  })

  it("general / single 同 priority 隔离：层内候选不串层；裸键跨层只给诊断", () => {
    const target = dsD4Target()
    const index = patchAnchorIndexOf(target)
    // ① 层内缺失：single:7 只列自己那条链（47 在 single:7 不存在，general 的 47 不得混进来）
    const inSingle = applyPlanPatch(target, {
      ops: [{ op: "revise", ruleRef: "single:7:global:47", then: { action_case: "declareEnd" }, reason: "r" }],
    }, { anchorIndex: index })
    expect(inSingle.ok).toBe(false)
    if (inSingle.ok) return
    const singleMsg = inSingle.errors.join("\n")
    expect(singleMsg).toContain("layer single:7: the global chain has 6 rule(s) at priorities 5, 6, 7, 8, 9, 10")
    expect(singleMsg).toContain("single:7:global:10 (then=playCard card_def_id=333011)")
    expect(singleMsg).not.toContain("general:global:")

    // ② 层归属不明（裸 global:10）：两层都有同 priority ⇒ 列出两层并明说 harness 不补前缀
    const bare = applyPlanPatch(target, {
      ops: [{ op: "remove", ruleRef: "global:10", reason: "r" }],
    }, { anchorIndex: index })
    expect(bare.ok).toBe(false)
    if (bare.ok) return
    const bareMsg = bare.errors.join("\n")
    expect(bareMsg).toContain("available layers: general / single:7")
    expect(bareMsg).toContain("priority 10 exists in: general:global:10 (then=useSkill), single:7:global:10 (then=playCard card_def_id=333011)")
    expect(bareMsg).toContain("the harness does not guess it")

    // ③ 形态近似按层前缀归层：single:7:10 ⇒ did you mean single:7:global:10（同 priority 的
    //    general:global:10 是另一条规则，不得被当成候选）
    const shaped = parsePlanPatchCommand(
      { ops: [{ op: "remove", ruleRef: "single:7:10", reason: "r" }] },
      { anchorIndex: index },
    )
    expect(shaped.ok).toBe(false)
    if (shaped.ok) return
    expect(shaped.errors[0]).toContain('did you mean "single:7:global:10"')
    expect(shaped.errors[0]).toContain("single:7:global:10 (then=playCard card_def_id=333011)")
    expect(shaped.errors[0]).not.toContain("general:global:10")

    // ④ 该层确实没有的键：说「在 single:7 也不存在」，而不是去别的层里找
    const shapedMissing = parsePlanPatchCommand(
      { ops: [{ op: "remove", ruleRef: "single:7:47", reason: "r" }] },
      { anchorIndex: index },
    )
    expect(shapedMissing.ok).toBe(false)
    if (shapedMissing.ok) return
    expect(shapedMissing.errors[0]).toContain('"single:7:global:47" is not in layer single:7 either')
    expect(shapedMissing.errors[0]).not.toContain("(then=elementalTuning)")
  })

  it("phase 锚点：未声明的 phaseId 给闭集，已声明链给最近候选；单树键面按无层形态修复", () => {
    const target = dsD4Target()
    const index = patchAnchorIndexOf(target)
    const unknownPhase = applyPlanPatch(target, {
      ops: [{ op: "remove", ruleRef: "general:phase:burst:10", reason: "r" }],
    }, { anchorIndex: index })
    expect(unknownPhase.ok).toBe(false)
    if (unknownPhase.ok) return
    const unknownMsg = unknownPhase.errors.join("\n")
    expect(unknownMsg).toContain('layer general declares no phase "burst" (available phaseIds: "early_game")')
    expect(unknownMsg).toContain("phase anchors are general:phase:<phaseId>:<priority>")

    const misplaced = applyPlanPatch(target, {
      ops: [{ op: "add", layer: "general", scope: "early_game", position: { after: "general:phase:early_game:99" }, then: { action_case: "declareEnd" }, reason: "r" }],
    }, { anchorIndex: index })
    expect(misplaced.ok).toBe(false)
    if (misplaced.ok) return
    const misplacedMsg = misplaced.errors.join("\n")
    expect(misplacedMsg).toContain('the phase "early_game" chain has 2 rule(s) at priorities 20, 21')
    expect(misplacedMsg).toContain("nearest anchor(s) to priority 99: general:phase:early_game:21 (then=playCard card_def_id=322007)")

    // 单树：层前缀不合法 ⇒ 形态修复候选按单树键面重写（general:47 → global:47）
    const single = treeOf("si0000000009", DS_D4_GENERAL_RULES)
    const singleIndex = patchAnchorIndexOf(single)
    const singleParsed = parsePlanPatchCommand(
      { ops: [{ op: "remove", ruleRef: "general:47", reason: "r" }] },
      { anchorIndex: singleIndex },
    )
    expect(singleParsed.ok).toBe(false)
    if (singleParsed.ok) return
    expect(singleParsed.errors[0]).toContain('did you mean "global:47"')
    expect(singleParsed.errors[0]).toContain("general:global:47 (then=elementalTuning)".replace("general:global:47", "global:47"))

    // 单树缺键：同一条 global 链的最近候选（键不带层前缀）
    const singleMissing = applyPlanPatch(single, {
      ops: [{ op: "revise", ruleRef: "global:48", then: { action_case: "declareEnd" }, reason: "r" }],
    }, { anchorIndex: singleIndex })
    expect(singleMissing.ok).toBe(false)
    if (singleMissing.ok) return
    const singleMsg = singleMissing.errors.join("\n")
    expect(singleMsg).toContain("the current tree: the global chain has 25 rule(s)")
    expect(singleMsg).toContain("nearest anchor(s) to priority 48: global:47 (then=elementalTuning), global:49 (then=useSkill)")
  })

  it("落盘现场绑定（归档未随工作树分发时跳过）：control 复现归档两句，treatment 给可用锚点", () => {
    const archive = fileURLToPath(new URL("../../../output/decision-value-counterfactual-20261110/", import.meta.url))
    const plansDir = join(archive, "treatment-r1/portfolios/deepseek-flash/v4.0/4/plans")
    const transcript = join(archive, "attempt-2-scene/treatment-r1/portfolios/deepseek-flash/v4.0/4/reflect.transcript.jsonl")
    if (!existsSync(plansDir) || !existsSync(transcript)) return // `output/` 不入库 ⇒ 归档只在执行机工作树上
    const general = JSON.parse(readFileSync(join(plansDir, "general.r0.json"), "utf-8")) as GamePlanV1
    const single = JSON.parse(readFileSync(join(plansDir, "single.7.r0.json"), "utf-8")) as GamePlanV1
    const turn3 = readFileSync(transcript, "utf-8")
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as { turn: number; raw: string })
      .find((record) => record.turn === 3)!
    const ops = (JSON.parse(turn3.raw) as { ops: unknown[] }).ops
    const target = { general, singles: [{ label: "7", plan: single }] }

    const control = parsePlanPatchCommand({ ops })
    expect(control.ok).toBe(false)
    if (control.ok) return
    expect(control.errors).toEqual([
      "ops[5].position.after has an invalid ruleRef: general:47",
      "ops[6].position.before has an invalid ruleRef: general:49",
    ])

    const treatment = parsePlanPatchCommand({ ops }, { anchorIndex: patchAnchorIndexOf(target) })
    expect(treatment.ok).toBe(false)
    if (treatment.ok) return
    const text = treatment.errors.join("\n")
    expect(text).toContain('"general:47" is a layer prefix plus a bare priority')
    expect(text).toContain("(then=elementalTuning)")
    expect(text).toContain("general:global:49 (then=useSkill)")
  })
})

describe("insertBefore patch support (add / revise)", () => {
  it("supports insertBefore on add and revise (including null removal) and rejects invalid anchor syntax", () => {
    const base: GamePlanV1 = {
      version: "GamePlanV1",
      planId: "single000001",
      parentPlanId: null,
      createdAt: "2026-11-25T00:00:00.000Z",
      author: "manual",
      context: { deckCode: "D", opponent: { kind: "known_deck", deckCode: "O" } },
      predictions: { winRateEstimate: 0.5, expectedRounds: 7, confidence: 0.5, keyThreats: [] },
      opening: { chooseActive: [], mulligan: [], reroll: [] },
      phases: [],
      rules: [{ priority: 1, when: [], then: { action_case: "declareEnd" }, reason: "end" }],
      fallback: { policy: "conservative" },
    }

    const bad = parsePlanPatchCommand({
      ops: [{ op: "revise", ruleRef: "global:1", insertBefore: "bad_anchor", reason: "bad" }],
    })
    expect(bad.ok).toBe(false)

    const added = parsePlanPatchCommand({
      ops: [
        { op: "add", then: { action_case: "declareEnd" }, insertBefore: "global:29", reason: "splice" },
        { op: "revise", ruleRef: "global:1", insertBefore: "phase:mid_game:5", reason: "anchor existing" },
      ],
    })
    expect(added.ok).toBe(true)
    if (!added.ok) return
    const applied = applyPlanPatch(base, added.cmd)
    expect(applied.ok).toBe(true)
    if (!applied.ok) return
    expect(applied.plan.rules.find((r) => r.priority === 1)?.insertBefore).toBe("phase:mid_game:5")
    expect(applied.plan.rules.find((r) => r.priority === 2)?.insertBefore).toBe("global:29")

    const cleared = parsePlanPatchCommand({
      ops: [{ op: "revise", ruleRef: "global:1", insertBefore: null, reason: "clear anchor" }],
    })
    expect(cleared.ok).toBe(true)
    if (!cleared.ok) return
    const appliedClear = applyPlanPatch(applied.plan, cleared.cmd)
    expect(appliedClear.ok).toBe(true)
    if (!appliedClear.ok) return
    expect(appliedClear.plan.rules.find((r) => r.priority === 1)).not.toHaveProperty("insertBefore")

    const floorIntentAnchor = parsePlanPatchCommand({
      ops: [{ op: "add", then: { action_case: "declareEnd" }, insertBefore: "intent:setup_oz:5", reason: "v2 intent anchor on floor" }],
    })
    expect(floorIntentAnchor.ok).toBe(true)

    const badAddIntentLocal = parsePlanPatchCommand({
      ops: [{ op: "add", intentRef: "setup_oz", then: { action_case: "declareEnd" }, insertBefore: "global:5", reason: "invalid" }],
    })
    expect(badAddIntentLocal.ok).toBe(false)

    const badReviseIntentLocal = parsePlanPatchCommand({
      ops: [{ op: "revise", ruleRef: "intent:setup_oz:global:1", insertBefore: "global:5", reason: "invalid" }],
    })
    expect(badReviseIntentLocal.ok).toBe(false)
  })

  it("supports clearing sets and setsTurn via revise null while keeping rule behavior intact", () => {
    const base: GamePlanV1 = {
      version: "GamePlanV1",
      planId: "flag000001",
      parentPlanId: null,
      createdAt: "2026-12-02T00:00:00.000Z",
      author: "manual",
      context: { deckCode: "D", opponent: { kind: "unknown_deck" } },
      predictions: { winRateEstimate: 0.5, expectedRounds: 7, confidence: 0.5, keyThreats: [] },
      opening: { chooseActive: [], mulligan: [], reroll: [] },
      phases: [],
      rules: [
        { priority: 2, when: [{ field: "dice.total", op: ">=", value: 2 }], then: { action_case: "playCard", card_def_id: 333002 }, sets: ["game_buff"], reason: "adeptus" },
        { priority: 4, when: [{ field: "dice.total", op: ">=", value: 1 }], then: { action_case: "elementalTuning" }, setsTurn: ["tuned_once"], reason: "tune" },
      ],
      fallback: { policy: "conservative" },
    }

    const parsed = parsePlanPatchCommand({
      ops: [
        { op: "revise", ruleRef: "global:2", sets: null, reason: "clear dead game flag writer" },
        { op: "revise", ruleRef: "global:4", setsTurn: null, when: [{ field: "dice.total", op: ">=", value: 2 }], reason: "clear dead turn flag and tighten dice" },
      ],
    })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const applied = applyPlanPatch(base, parsed.cmd)
    expect(applied.ok).toBe(true)
    if (!applied.ok) return
    const r2 = applied.plan.rules.find((r) => r.priority === 2)
    const r4 = applied.plan.rules.find((r) => r.priority === 4)
    expect(r2).toBeDefined()
    expect(r2?.sets).toBeUndefined()
    expect(r2?.then).toEqual({ action_case: "playCard", card_def_id: 333002 })
    expect(r4).toBeDefined()
    expect(r4?.setsTurn).toBeUndefined()
    expect(r4?.when).toEqual([{ field: "dice.total", op: ">=", value: 2 }])
  })
})

// ── WP1：分层意图键的 patch 解析与应用（evolutionV3 opt-in）──────────────────
describe("WP1 分层意图键：patch 解析应用 + 锚点索引（evolutionV3 opt-in）", () => {
  const intentRule = (priority: number, reason = `i${priority}`) =>
    ({ priority, then: { action_case: "declareEnd" as const }, reason })

  /** 两层树：general 与 single 声明**同名**意图 setup（碰撞现场） */
  function v2Portfolio(firstMoves: 0 | 1 | 2 = 0): { general: GamePlanV1; singles: Array<{ label: string; plan: GamePlanV1 }> } {
    const make = (planId: string, rulePriority: number, intentPriority: number): GamePlanV1 => ({
      version: "GamePlanV2",
      planId,
      parentPlanId: null,
      createdAt: "2026-12-04T00:00:00.000Z",
      author: "manual",
      context: { deckCode: "ABC", opponent: { kind: "unknown_deck" } },
      predictions: { winRateEstimate: 0.5, expectedRounds: 7, confidence: 0.5, keyThreats: [] },
      opening: {
        chooseActive: Array.from({ length: firstMoves }, () => ({ characterDefId: 1104, reason: "opening" })),
        mulligan: [],
        reroll: [],
      },
      phases: [],
      rules: [{ priority: rulePriority, then: { action_case: "declareEnd" }, reason: "floor" }],
      intents: [{
        id: "setup",
        entry_priority: 1,
        entry_when: [],
        rules: [intentRule(intentPriority)],
        next: [],
      }],
      fallback: { policy: "conservative" },
    } as unknown as GamePlanV1)
    return {
      general: make("ge0000000001", 10, 3),
      singles: [{ label: "hongniu", plan: make("si0000000001", 20, 7) }],
    }
  }

  it("缺省开关：分层意图键仍是非法 ruleRef（旧行为逐字节不变）", () => {
    const parsed = parsePlanPatchCommand({
      ops: [{ op: "revise", ruleRef: "general:intent:setup:global:3", when: [], reason: "r" }],
    })
    expect(parsed.ok).toBe(false)
    if (parsed.ok) return
    expect(parsed.errors.join("\n")).toContain("ruleRef is invalid")

    const applied = applyPlanPatch(v2Portfolio(), {
      ops: [{ op: "revise", ruleRef: "general:intent:setup:global:3", when: [], reason: "r" }],
    })
    expect(applied.ok).toBe(false)
    if (applied.ok) return
    expect(applied.errors.join("\n")).toContain("ruleRef is invalid")
  })

  it("V3：parsePlanPatchCommand 接受分层意图键；旧无前缀意图键在 portfolio 下仍被拒并给出新指引", () => {
    const ok = parsePlanPatchCommand(
      { ops: [{ op: "revise", ruleRef: "single:hongniu:intent:setup:global:7", when: [], reason: "r" }] },
      { evolutionV3: true },
    )
    expect(ok.ok).toBe(true)

    const bare = applyPlanPatch(v2Portfolio(), {
      ops: [{ op: "remove", ruleRef: "intent:setup:global:3", reason: "r" }],
    }, { evolutionV3: true })
    expect(bare.ok).toBe(false)
    if (bare.ok) return
    expect(bare.errors.join("\n")).toContain("without a layer prefix cannot be resolved on a portfolio target")
    expect(bare.errors.join("\n")).toContain("general:intent:<id>:global:<priority>")
  })

  it("V3：两层同名意图互不碰撞——revise/remove 各自命中本层的意图局部规则", () => {
    const target = v2Portfolio()
    const revised = applyPlanPatch(target, {
      ops: [
        { op: "revise", ruleRef: "general:intent:setup:global:3", when: [{ field: "dice.total", op: ">=", value: 2 }], reason: "general intent" },
        { op: "remove", ruleRef: "single:hongniu:intent:setup:global:7", reason: "single intent" },
      ],
    }, { evolutionV3: true })
    expect(revised.ok).toBe(true)
    if (!revised.ok) return
    const generalIntents = (revised.portfolio.general as unknown as { intents: Array<{ id: string; rules: Array<{ priority: number; when?: unknown }> }> }).intents
    const singleIntents = (revised.portfolio.singles[0].plan as unknown as { intents: Array<{ id: string; rules: Array<{ priority: number }> }> }).intents
    expect(generalIntents.find((i) => i.id === "setup")?.rules.find((r) => r.priority === 3)?.when)
      .toEqual([{ field: "dice.total", op: ">=", value: 2 }])
    expect(singleIntents.find((i) => i.id === "setup")?.rules).toEqual([])
    // 未触及的 floor 规则不动
    expect(revised.portfolio.general.rules[0].priority).toBe(10)
  })

  it("V3：意图不存在 / 层不存在 / 意图内 phase 作用域一律拒收（闭集）", () => {
    const missingIntent = applyPlanPatch(v2Portfolio(), {
      ops: [{ op: "remove", ruleRef: "general:intent:nope:global:3", reason: "r" }],
    }, { evolutionV3: true })
    expect(missingIntent.ok).toBe(false)
    if (missingIntent.ok) return
    expect(missingIntent.errors.join("\n")).toContain('intent "nope" does not exist in layer general')

    const missingLayer = applyPlanPatch(v2Portfolio(), {
      ops: [{ op: "remove", ruleRef: "single:nope:intent:setup:global:7", reason: "r" }],
    }, { evolutionV3: true })
    expect(missingLayer.ok).toBe(false)
    if (missingLayer.ok) return
    expect(missingLayer.errors.join("\n")).toContain("the ruleRef layer does not exist")

    const missingRule = applyPlanPatch(v2Portfolio(), {
      ops: [{ op: "remove", ruleRef: "general:intent:setup:global:99", reason: "r" }],
    }, { evolutionV3: true })
    expect(missingRule.ok).toBe(false)
    if (missingRule.ok) return
    expect(missingRule.errors.join("\n")).toContain('does not exist in intent "setup" of layer general')
  })

  it("V3：单树目标不接受分层意图键（单树无层语义）", () => {
    const tree = v2Portfolio().general
    const applied = applyPlanPatch(tree, {
      ops: [{ op: "revise", ruleRef: "general:intent:setup:global:3", when: [], reason: "r" }],
    }, { evolutionV3: true })
    expect(applied.ok).toBe(false)
    if (applied.ok) return
    // 单树路径不开开关 ⇒ 键面非法（与旧错误文案一致）
    expect(applied.errors.join("\n")).toContain("ruleRef is invalid")
  })

  it("V3：H4 门控仍生效——V1 层树上的分层意图键被拒收", () => {
    const v1 = v2Portfolio()
    ;(v1.general as unknown as { version: string }).version = "GamePlanV1"
    const applied = applyPlanPatch(v1, {
      ops: [{ op: "remove", ruleRef: "general:intent:setup:global:3", reason: "r" }],
    }, { evolutionV3: true })
    expect(applied.ok).toBe(false)
    if (applied.ok) return
    expect(applied.errors.join("\n")).toContain("intent ops require a GamePlanV2 tree")
  })

  it("V3：revise_script 可用分层脚本步键寻址（intentRef 与 ruleRef 二选一纪律不变）", () => {
    const target = v2Portfolio()
    const withScript = target.general as unknown as { intents: Array<{ id: string; script?: unknown }> }
    withScript.intents[0].script = { steps: [{ then: { action_case: "declareEnd" }, reason: "s0" }] }
    const applied = applyPlanPatch(target, {
      ops: [{ op: "revise_script", layer: "general", ruleRef: "general:intent:setup:script:0", script: null, reason: "clear script" }],
    }, { evolutionV3: true })
    expect(applied.ok).toBe(true)
    if (!applied.ok) return
    const intents = (applied.portfolio.general as unknown as { intents: Array<{ id: string; script?: unknown }> }).intents
    expect(intents[0].script).toBeUndefined()
  })

  it("patchAnchorIndexOf：缺省按 intent:<id> 合并两层（旧行为）；V3 按层拆开、键带层前缀", () => {
    const target = v2Portfolio()
    // 旧行为：两层同名意图的锚点落进同一个 `intent:setup` 桶（碰撞现场）
    const legacy = patchAnchorIndexOf(target)
    const legacyIntent = legacy.layers.get("intent:setup")
    expect(legacyIntent?.anchors.map((a) => a.priority)).toEqual([3, 7])
    expect(legacy.layers.has("general:intent:setup")).toBe(false)

    const v3 = patchAnchorIndexOf(target, { evolutionV3: true })
    expect(v3.layers.get("general:intent:setup")?.anchors.map((a) => a.ref)).toEqual(["general:intent:setup:global:3"])
    expect(v3.layers.get("single:hongniu:intent:setup")?.anchors.map((a) => a.ref)).toEqual(["single:hongniu:intent:setup:global:7"])
    expect(v3.layers.has("intent:setup")).toBe(false)
  })
})

/**
 * Phase 2 复合编辑 op：split_rule（原子规则分裂）。
 * 钉住：① children ≥2 与 DecisionRule 字段闭集；② global / phase 原位替换（可复用旧 priority）；
 * ③ 1 个 op 计入配额（不展开）；④ 非法输入整批拒绝；⑤ verdict 审计字段 + appliedOps 原样；
 * ⑥ 同输入确定性、portfolio 只触及目标层并重算 planId；reflexRules 原样保留。
 */
describe("split_rule（Phase 2：原子规则分裂）", () => {
  const child = (priority: number, extra: Partial<PatchRuleChild> = {}): PatchRuleChild => ({
    priority,
    when: [{ field: "round", op: "==", value: 1 }],
    then: { action_case: "elementalTuning" },
    ...extra,
  })

  it("parse：children ≥2 且沿用 DecisionRule 字段闭集；不足 2 条 / 形状非法 / 重复 priority / 未知键被拒", () => {
    const ok = parsePlanPatchCommand({
      ops: [{
        op: "split_rule",
        ruleRef: "global:5",
        children: [child(4), child(6, { reason: "自写理由", sets: ["seen_x"], setsTurn: ["turn_y"], insertBefore: "global:20" })],
        reason: "按回合拆调岩",
      }],
    })
    expect(ok.ok).toBe(true)
    if (ok.ok) {
      expect(ok.cmd.ops[0]).toMatchObject({ op: "split_rule", ruleRef: "global:5", children: [{ priority: 4 }, { priority: 6, reason: "自写理由" }] })
    }
    const bad: Array<[unknown, string]> = [
      [{ op: "split_rule", ruleRef: "global:5", children: [child(4)], reason: "r" }, "at least 2 replacement rules"],
      [{ op: "split_rule", ruleRef: "global:5", reason: "r" }, "children is required"],
      [{ op: "split_rule", ruleRef: "global:5", children: "no", reason: "r" }, "children is required"],
      [{ op: "split_rule", ruleRef: "global:5", children: [child(4), null], reason: "r" }, "children[1] must be an object"],
      [{ op: "split_rule", ruleRef: "global:5", children: [child(4), child(5, { priority: "6" as never })], reason: "r" }, "children[1].priority is required"],
      [{ op: "split_rule", ruleRef: "global:5", children: [child(4), { priority: 6 }], reason: "r" }, "children[1].then is required"],
      [{ op: "split_rule", ruleRef: "global:5", children: [child(4), child(6, { when: "x" as never })], reason: "r" }, "children[1].when must be an array"],
      [{ op: "split_rule", ruleRef: "global:5", children: [child(4), child(6, { reason: "" })], reason: "r" }, "children[1].reason must be a non-empty string"],
      [{ op: "split_rule", ruleRef: "global:5", children: [child(4), child(6, { sets: "x" as never })], reason: "r" }, "children[1].sets must be an array"],
      [{ op: "split_rule", ruleRef: "global:5", children: [child(4), child(6, { setsTurn: [1 as never] })], reason: "r" }, "children[1].setsTurn[0] must be a non-empty flag-name string"],
      [{ op: "split_rule", ruleRef: "global:5", children: [child(4), child(6, { insertBefore: "bogus" })], reason: "r" }, "children[1].insertBefore is invalid"],
      [{ op: "split_rule", ruleRef: "global:5", children: [child(4), child(6, { bin: 1 } as unknown as Partial<PatchRuleChild>)], reason: "r" }, "children[1] has unknown keys: bin"],
      [{ op: "split_rule", ruleRef: "global:5", children: [child(4), child(4)], reason: "r" }, "duplicates ops[0].children[0].priority"],
      [{ op: "split_rule", ruleRef: "global:5", children: [child(4), child(6)], reason: "r", layer: "general" }, "has unknown keys: layer"],
      [{ op: "split_rule", ruleRef: "opening:0", children: [child(4), child(6)], reason: "r" }, "addresses the opening section as a whole"],
      [{ op: "split_rule", ruleRef: "bogus", children: [child(4), child(6)], reason: "r" }, "ruleRef is invalid"],
      [{ op: "split_rule", ruleRef: "global:5", children: [child(4), child(6)], reason: "r", when: [] }, "has unknown keys: when"],
    ]
    for (const [op, needle] of bad) {
      const r = parsePlanPatchCommand({ ops: [op] })
      expect(r.ok, JSON.stringify(op)).toBe(false)
      if (!r.ok) expect(r.errors.join("\n"), JSON.stringify(op)).toContain(needle)
    }
  })

  it("apply 单树 global：原位替换（旧 priority 可复用）、子字段保留、reason 缺省继承、原树不可变、审计字段齐全", () => {
    const plan = basePlan()
    const parsed = parsePlanPatchCommand({
      ops: [{
        op: "split_rule",
        ruleRef: "global:5",
        children: [
          { priority: 4, when: [{ field: "round", op: "==", value: 1 }], then: { action_case: "elementalTuning" }, reason: "R1 调岩" },
          { priority: 5, when: [{ field: "round", op: ">=", value: 2 }], then: { action_case: "elementalTuning" }, sets: ["tuned_geo"], setsTurn: ["round_tuned"], insertBefore: "global:20" },
        ],
        reason: "按回合拆调岩",
      }],
    })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const r = applyPlanPatch(plan, parsed.cmd)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const rules = [...r.plan.rules].sort((a, b) => a.priority - b.priority)
    expect(rules.map((x) => x.priority)).toEqual([4, 5, 20])
    expect(rules[0].reason).toBe("R1 调岩")
    expect(rules[0].when).toEqual([{ field: "round", op: "==", value: 1 }])
    const reused = rules.find((x) => x.priority === 5)!
    expect(reused.reason).toBe("按回合拆调岩")
    expect(reused.sets).toEqual(["tuned_geo"])
    expect(reused.setsTurn).toEqual(["round_tuned"])
    expect(reused.insertBefore).toBe("global:20")
    // 原树不被修改
    expect(plan.rules.map((x) => x.priority)).toEqual([5, 20])
    expect(plan.rules.find((x) => x.priority === 5)!.when).toEqual([{ field: "self.active.element", op: "==", value: "geo" }])
    // 审计：1 条 verdict 携带 op / 目标 / 产出键；appliedOps 原样 = parse 后的 op（不展开子规则）
    expect(r.verdicts).toHaveLength(1)
    expect(r.verdicts[0]).toMatchObject({
      ruleRef: "global:5",
      verdict: "revise",
      source: "patch",
      op: "split_rule",
      targetRef: "global:5",
      producedRefs: ["global:4", "global:5"],
    })
    expect(r.verdicts[0].justification).toContain("patch:split_rule")
    expect(r.verdicts[0].justification).toContain("global:4")
    expect(r.verdicts[0].justification).toContain("按回合拆调岩")
    expect(r.appliedOps).toHaveLength(1)
    expect(r.appliedOps).toEqual(parsed.cmd.ops)
    expect(r.appliedOps[0].op).toBe("split_rule")
  })

  it("apply 单树 phase：原位替换、其它链不动、reflexRules 保留", () => {
    const plan = basePlan()
    const withReflex = plan as unknown as { reflexRules?: unknown[] }
    withReflex.reflexRules = [{ priority: 99, when: [], then: { action_case: "declareEnd" }, reason: "Tier 0" }]
    const reflexBefore = structuredClone(withReflex.reflexRules)
    const r = applyPlanPatch(plan, {
      ops: [{ op: "split_rule", ruleRef: "phase:burst:10", children: [child(9, { reason: "早" }), child(11)], reason: "按回合拆爆发" }],
    })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.plan.phases[0].rules.map((x) => x.priority).sort((a, b) => a - b)).toEqual([9, 11])
    expect(r.plan.rules.map((x) => x.priority)).toEqual([5, 20])
    expect(r.verdicts[0]).toMatchObject({ ruleRef: "phase:burst:10", op: "split_rule", producedRefs: ["phase:burst:9", "phase:burst:11"] })
    expect((r.plan as unknown as { reflexRules?: unknown[] }).reflexRules).toEqual(reflexBefore)
  })

  it("apply 拒收：目标不存在 / 子 priority 撞同链既有规则 / 重复子 priority → 整批拒绝、原树不动", () => {
    const plan = basePlan()
    const missing = applyPlanPatch(plan, {
      ops: [{ op: "split_rule", ruleRef: "global:77", children: [child(4), child(6)], reason: "r" }],
    })
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.errors.join("\n")).toContain("global:77")

    const collision = applyPlanPatch(plan, {
      ops: [
        { op: "remove", ruleRef: "global:20", reason: "先删" },
        { op: "split_rule", ruleRef: "global:5", children: [child(20), child(6)], reason: "子规则撞 20" },
      ],
    })
    expect(collision.ok).toBe(false)
    if (!collision.ok) expect(collision.errors.join("\n")).toContain("collides with an existing rule")
    // 全或无：同命令第一条 remove 也未应用
    expect(plan.rules.map((x) => x.priority)).toEqual([5, 20])

    // 同命令先 split 后 remove 新键（闭集按命令前的树求）→ 拒收
    const chained = applyPlanPatch(plan, {
      ops: [
        { op: "split_rule", ruleRef: "global:5", children: [child(4), child(6)], reason: "拆" },
        { op: "remove", ruleRef: "global:4", reason: "再删新键" },
      ],
    })
    expect(chained.ok).toBe(false)

    // 重复子 priority（手写命令绕过 parse）→ 预检拒收
    const duplicate = applyPlanPatch(plan, {
      ops: [{ op: "split_rule", ruleRef: "global:5", children: [child(4), child(4)], reason: "r" }],
    })
    expect(duplicate.ok).toBe(false)
    if (!duplicate.ok) expect(duplicate.errors.join("\n")).toContain("duplicates ops[0].children[0].priority")
  })

  it("配额：split_rule 按 1 个 op 计（子规则不展开）；maxOps 上限自然生效", () => {
    const op = (ref: string, pri: number) => ({ op: "split_rule", ruleRef: ref, children: [child(pri), child(pri + 1)], reason: "r" })
    expect(parsePlanPatchCommand({ ops: [op("global:5", 100)] }, { maxOps: 1 }).ok).toBe(true)
    const two = parsePlanPatchCommand({ ops: [op("global:5", 100), op("global:20", 200)] }, { maxOps: 1 })
    expect(two.ok).toBe(false)
    if (!two.ok) expect(two.errors.join("\n")).toContain("at most 1")
    expect(parsePlanPatchCommand({ ops: Array.from({ length: 8 }, (_, i) => op(`global:${i + 1}`, 1000 + i * 2)) }).ok).toBe(true)
    const nine = parsePlanPatchCommand({ ops: Array.from({ length: 9 }, (_, i) => op(`global:${i + 1}`, 1000 + i * 2)) })
    expect(nine.ok).toBe(false)
    if (!nine.ok) expect(nine.errors.join("\n")).toContain("at most 8")
  })

  it("确定性：同输入两次合并结果一致、computePlanId 变化可复现；portfolio 只触及目标层并重算 planId", () => {
    const plan = basePlan()
    const parsed = parsePlanPatchCommand({
      ops: [{ op: "split_rule", ruleRef: "global:5", children: [child(4), child(6)], reason: "r" }],
    })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const a = applyPlanPatch(plan, parsed.cmd)
    const b = applyPlanPatch(plan, parsed.cmd)
    expect(a.ok && b.ok).toBe(true)
    if (!a.ok || !b.ok) return
    expect(a.plan).toEqual(b.plan)
    expect(computePlanId(a.plan)).toBe(computePlanId(b.plan))
    expect(computePlanId(a.plan)).not.toBe(computePlanId(plan))

    const general = basePlan()
    general.planId = "ge0000000001"
    general.context = { deckCode: "ABC", opponent: { kind: "unknown_deck" } }
    const single = basePlan()
    single.planId = "si0000000001"
    single.context = { deckCode: "ABC", opponent: { kind: "known_deck", deckCode: "DEF" } }
    const withReflex = general as unknown as { reflexRules?: unknown[] }
    withReflex.reflexRules = [{ priority: 99, when: [], then: { action_case: "declareEnd" }, reason: "Tier 0" }]
    const target = { general, singles: [{ label: "hongniu", plan: single }] }
    const pcmd = parsePlanPatchCommand({
      ops: [{ op: "split_rule", ruleRef: "general:global:5", children: [child(4), child(6)], reason: "r" }],
    })
    expect(pcmd.ok).toBe(true)
    if (!pcmd.ok) return
    const p1 = applyPlanPatch(target, pcmd.cmd)
    const p2 = applyPlanPatch(target, pcmd.cmd)
    expect(p1.ok && p2.ok).toBe(true)
    if (!p1.ok || !p2.ok) return
    expect(p1.touchedLayers).toEqual(["general"])
    expect(p1.portfolio.general.planId).not.toBe("ge0000000001")
    expect(p1.portfolio.general.planId).toBe(p2.portfolio.general.planId)
    expect(p1.portfolio.singles[0].plan.planId).toBe("si0000000001")
    expect(p1.verdicts[0]).toMatchObject({ ruleRef: "general:global:5", producedRefs: ["general:global:4", "general:global:6"] })
    expect((p1.portfolio.general as unknown as { reflexRules?: unknown[] }).reflexRules).toEqual(withReflex.reflexRules)
    expect(general.rules.map((x) => x.priority)).toEqual([5, 20])

    // 层纪律：裸 ruleRef 拒收；单树带层前缀拒收
    const bare = applyPlanPatch(target, {
      ops: [{ op: "split_rule", ruleRef: "global:5", children: [child(4), child(6)], reason: "r" }],
    })
    expect(bare.ok).toBe(false)
    if (!bare.ok) expect(bare.errors.join("\n")).toContain("must carry a layer prefix")
    const prefixed = applyPlanPatch(basePlan(), {
      ops: [{ op: "split_rule", ruleRef: "general:global:5", children: [child(4), child(6)], reason: "r" }],
    })
    expect(prefixed.ok).toBe(false)
    if (!prefixed.ok) expect(prefixed.errors.join("\n")).toContain("does not accept a layer-prefixed ruleRef")
  })
})

describe("thenFallbacks patch 支持（方向一）", () => {
  const fallbacks = [
    { then: { action_case: "elementalTuning" }, setsTurn: ["tuned"], reason: "先调和" },
    { then: { action_case: "declareEnd" } },
  ]
  const parseOps = (ops: unknown[]) => {
    const parsed = parsePlanPatchCommand({ ops })
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) throw new Error(parsed.errors.join("; "))
    return parsed.cmd
  }

  it("parse：revise / add / split_rule 子规则 / add_intent 规则接受合法 thenFallbacks", () => {
    const revise = parseOps([{ op: "revise", ruleRef: "global:5", thenFallbacks: fallbacks, reason: "加备选链" }])
    expect((revise.ops[0] as { thenFallbacks?: unknown }).thenFallbacks).toEqual(fallbacks)
    const add = parseOps([{ op: "add", then: { action_case: "declareEnd" }, thenFallbacks: fallbacks, reason: "新增带链规则" }])
    expect((add.ops[0] as { thenFallbacks?: unknown }).thenFallbacks).toEqual(fallbacks)
    const split = parseOps([{
      op: "split_rule",
      ruleRef: "global:5",
      children: [
        { priority: 4, then: { action_case: "elementalTuning" }, thenFallbacks: fallbacks },
        { priority: 6, then: { action_case: "declareEnd" } },
      ],
      reason: "拆分带链",
    }])
    expect((split.ops[0] as { children: Array<{ thenFallbacks?: unknown }> }).children[0]!.thenFallbacks).toEqual(fallbacks)
    const addIntent = parseOps([{
      op: "add_intent",
      intent: {
        id: "chain_intent",
        entry_priority: 10,
        entry_when: [],
        rules: [{ priority: 1, then: { action_case: "declareEnd" }, thenFallbacks: fallbacks, reason: "意图内链" }],
      },
      reason: "新增意图",
    }])
    expect(addIntent.ops[0]!.op).toBe("add_intent")
  })

  it("parse：畸形 thenFallbacks（空 / 超长 / 非对象 then / 未知键 / 坏旗标）一律拒绝", () => {
    const badList: unknown[] = [
      [],
      Array.from({ length: 5 }, () => ({ then: { action_case: "declareEnd" } })),
      [{ then: "bad" }],
      [{ then: { action_case: "declareEnd" }, bogus: true }],
      [{ then: { action_case: "declareEnd" }, sets: ["1bad"] }],
      "not-array",
    ]
    for (const bad of badList) {
      expect(parsePlanPatchCommand({ ops: [{ op: "revise", ruleRef: "global:5", thenFallbacks: bad, reason: "bad" }] }).ok).toBe(false)
      expect(parsePlanPatchCommand({ ops: [{ op: "add", then: { action_case: "declareEnd" }, thenFallbacks: bad, reason: "bad" }] }).ok).toBe(false)
      expect(parsePlanPatchCommand({
        ops: [{
          op: "split_rule",
          ruleRef: "global:5",
          children: [
            { priority: 4, then: { action_case: "elementalTuning" }, thenFallbacks: bad },
            { priority: 6, then: { action_case: "declareEnd" } },
          ],
          reason: "bad",
        }],
      }).ok).toBe(false)
    }
  })

  it("apply：revise 合并链、null 清空；add 携带链；split_rule 子规则保留链；ops 摘要随 thenFallbacks 变化", () => {
    const set = applyPlanPatch(basePlan(), parseOps([{
      op: "revise",
      ruleRef: "global:5",
      thenFallbacks: fallbacks,
      reason: "加备选链",
    }]))
    expect(set.ok).toBe(true)
    if (!set.ok) return
    expect(set.plan.rules.find((r) => r.priority === 5)!.thenFallbacks).toEqual(fallbacks)

    const cleared = applyPlanPatch(set.plan, parseOps([{
      op: "revise",
      ruleRef: "global:5",
      thenFallbacks: null,
      reason: "清掉备选链",
    }]))
    expect(cleared.ok).toBe(true)
    if (!cleared.ok) return
    expect(cleared.plan.rules.find((r) => r.priority === 5)).not.toHaveProperty("thenFallbacks")

    const added = applyPlanPatch(basePlan(), parseOps([{
      op: "add",
      scope: "global",
      position: "end",
      then: { action_case: "declareEnd" },
      thenFallbacks: fallbacks,
      reason: "新增带链规则",
    }]))
    expect(added.ok).toBe(true)
    if (!added.ok) return
    expect(added.plan.rules.find((r) => r.priority === 21)!.thenFallbacks).toEqual(fallbacks)

    const split = applyPlanPatch(basePlan(), parseOps([{
      op: "split_rule",
      ruleRef: "global:5",
      children: [
        { priority: 4, then: { action_case: "elementalTuning" }, thenFallbacks: fallbacks },
        { priority: 6, then: { action_case: "declareEnd" } },
      ],
      reason: "拆分带链",
    }]))
    expect(split.ok).toBe(true)
    if (!split.ok) return
    expect(split.plan.rules.find((r) => r.priority === 4)!.thenFallbacks).toEqual(fallbacks)

    const withChain = parseOps([{ op: "revise", ruleRef: "global:5", thenFallbacks: fallbacks, reason: "r" }])
    const withoutChain = parseOps([{ op: "revise", ruleRef: "global:5", when: [], reason: "r" }])
    expect(patchOpsSha256Of(withChain.ops)).not.toBe(patchOpsSha256Of(withoutChain.ops))
  })

  it("apply：add_intent 的意图局部规则保留 thenFallbacks", () => {
    const v2 = { ...basePlan(), version: "GamePlanV2", intents: [] } as unknown as GamePlanV1
    const cmd = parseOps([{
      op: "add_intent",
      intent: {
        id: "chain_intent",
        entry_priority: 10,
        entry_when: [],
        rules: [{ priority: 1, then: { action_case: "declareEnd" }, thenFallbacks: fallbacks, reason: "意图内链" }],
      },
      reason: "新增意图",
    }])
    const r = applyPlanPatch(v2, cmd)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const intents = (r.plan as unknown as { intents: Array<{ rules: Array<{ thenFallbacks?: unknown }> }> }).intents
    expect(intents[0]!.rules[0]!.thenFallbacks).toEqual(fallbacks)
  })
})
